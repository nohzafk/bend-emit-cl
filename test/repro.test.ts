// Failure records and shrinking in test/conformance.ts, on fixtures of their own
// (test/repro-fixtures, which test.sh's conformance loop does not run).
//
// Each run is on a copy of the harness in a temporary directory, so its records go to
// that copy's test/repros: the copy's src/emit-cl.ts and vendor/bend/bend2/bend.ts
// re-export this checkout's. With REPRO_TEST_MUTATE=exit, the copy's emitCl changes
// the Lisp it writes: total ends the Lisp process on a list holding a number of 7 or more.
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
let H = ""; // the harness copy

beforeAll(() => {
  // its real path: the harness names records by the real path of its own directory
  H = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-repro-")));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(H, rel)), { recursive: true });
    fs.writeFileSync(path.join(H, rel), text);
  };
  for (const rel of ["test/conformance.ts", "test/setup-env.ts", "tools/check-sbcl.sh", "BEND_VERSION"])
    put(rel, fs.readFileSync(path.join(ROOT, rel), "utf8"));
  put("vendor/bend/bend2/bend.ts", `export * from ${JSON.stringify(path.join(ROOT, "vendor/bend/bend2/bend.ts"))};\n`);
  put("src/backtrace.ts", `export * from ${JSON.stringify(path.join(ROOT, "src/backtrace.ts"))};\n`);
  const real = JSON.stringify(path.join(ROOT, "src/emit-cl.ts"));
  put(
    "src/emit-cl.ts",
    `import * as fs from "node:fs";
import { emitCl as real } from ${real};
export * from ${real};
export async function emitCl(...args: Parameters<typeof real>): ReturnType<typeof real> {
  const r = await real(...args);
  if (process.env.REPRO_TEST_MUTATE === "exit" && r.pub.total) {
    const pkg = args[2] ?? "conform.core";
    fs.appendFileSync(r.lispPath, \`
(in-package #:\${pkg})
(let ((orig (fdefinition '\${r.pub.total})))
  (setf (fdefinition '\${r.pub.total}) (lambda (xs) (if (some (lambda (x) (>= x 7)) xs) (sb-ext:exit :code 7 :abort t) (funcall orig xs)))))
\`);
  }
  return r;
}
`,
  );
  for (const f of ["nonscalar", "mutant"]) put(`fx-${f}/${f}.bend`, fs.readFileSync(path.join(ROOT, "test/repro-fixtures", `${f}.bend`), "utf8"));
});

afterAll(() => {
  if (H) fs.rmSync(H, { recursive: true, force: true });
});

async function conform(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", path.join(H, "test/conformance.ts"), ...args], { cwd: H, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { out: out + err, code: await p.exited };
}
// The records a run reports: kind and function -> directory.
const records = (out: string) => new Map([...out.matchAll(/^RECORD (.+): (\S+)$/gm)].map((m) => [m[1], m[2]]));
const readRecord = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "record.json"), "utf8"));
const shrunkList = (rec: any) => (rec.input.shrunk.values[0].xs as { v: number }[]).map((x) => x.v);

test("a Char that is not a Unicode scalar: a diff record, shrunk to one code, that --repro still fails on", async () => {
  const r = await conform(["fx-nonscalar/nonscalar.bend", "--cases", "15", "--seed", "1"]);
  expect(r.code, r.out).toBe(1);
  expect(r.out).toMatch(/^DIFF codes: /m);
  const dir = records(r.out).get("diff codes")!;
  expect(dir, r.out).toBeDefined();
  expect(dir.startsWith(path.join(H, "test", "repros") + path.sep)).toBe(true);
  const rec = readRecord(dir);
  expect(rec.kind).toBe("diff");
  expect(rec.function).toBe("codes");
  expect(rec.selfContained).toBe(true);
  expect(fs.existsSync(path.join(dir, rec.core))).toBe(true);
  // the shrunk input: one code, a surrogate or past U+10FFFF
  const xs = shrunkList(rec);
  expect(xs.length, JSON.stringify(rec.input)).toBe(1);
  expect((xs[0] >= 0xd800 && xs[0] <= 0xdfff) || xs[0] > 0x10ffff).toBe(true);
  expect(rec.output.shrunk.reference).not.toBe(rec.output.shrunk.lisp);
  // the record reruns from its own copy, whatever the fixture holds now
  fs.writeFileSync(path.join(H, "fx-nonscalar/nonscalar.bend"), "import Base\n");
  const again = await conform(["--repro", dir]);
  expect(again.code, again.out).toBe(1);
  expect(again.out).toContain("STILL FAILS");
}, 300_000);

test("a Lisp that ends on a case: a lisp-fail record, shrunk to [7]", async () => {
  const r = await conform(["fx-mutant/mutant.bend", "--cases", "15", "--seed", "1"], { REPRO_TEST_MUTATE: "exit" });
  expect(r.code, r.out).toBe(1);
  expect(r.out).toMatch(/^LISP LANE FAILED: total: /m);
  const dir = records(r.out).get("lisp-fail total")!;
  expect(dir, r.out).toBeDefined();
  const rec = readRecord(dir);
  expect(rec.kind).toBe("lisp-fail");
  expect(shrunkList(rec)).toEqual([7]);
  expect(rec.output.shrunk).toEqual({ reference: "7n", lisp: null });
  const again = await conform(["--repro", dir], { REPRO_TEST_MUTATE: "exit" });
  expect(again.code, again.out).toBe(1);
}, 300_000);
