// Generated variants (test/variants.ts, test/templates.ts): a variant that fails is shrunk
// by its settings, then recorded with its template and settings.
//
// The run is on a copy of the harness in a temporary directory, as in test/repro.test.ts:
// the copy's src/emit-cl.ts re-exports this checkout's, and its emitCl, when
// VARIANTS_TEST_MUTATE=1, changes the Lisp of a core that holds an Array and a Sel of three
// or more constructors (the `once` template with kind=array and branches >= 3): psum
// answers its value with the lowest bit flipped. The emitter itself has no such fault.
// The copy's emitter has no command line, so no variant of the module template runs on it.
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generate, parseName } from "./templates.ts";

const ROOT = path.resolve(import.meta.dir, "..");
let H = "";

beforeAll(() => {
  H = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-variants-")));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(H, rel)), { recursive: true });
    fs.writeFileSync(path.join(H, rel), text);
  };
  for (const rel of ["test/conformance.ts", "test/conformance-answer.ts", "test/setup-env.ts", "test/templates.ts", "test/variants.ts", "tools/bend-binary.ts", "tools/check-sbcl.sh", "BEND_VERSION"]) put(rel, fs.readFileSync(path.join(ROOT, rel), "utf8"));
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
  const src = fs.readFileSync(args[0], "utf8");
  if (process.env.VARIANTS_TEST_MUTATE === "1" && src.includes("Array<") && src.includes("Sc{}") && r.pub.psum) {
    const pkg = args[2] ?? "conform.core";
    fs.appendFileSync(r.lispPath, \`
(in-package #:\${pkg})
(let ((orig (fdefinition '\${r.pub.psum})))
  (setf (fdefinition '\${r.pub.psum}) (lambda (&rest xs) (logxor 1 (apply orig xs)))))
\`);
  }
  return r;
}
`,
  );
});

afterAll(() => {
  if (H) fs.rmSync(H, { recursive: true, force: true });
});

async function variants(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", path.join(H, "test/variants.ts"), ...args], { cwd: H, stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { out: out + err, code: await p.exited };
}

test("a variant's name writes it again byte for byte", () => {
  const name = "once:kind=array,branches=4,rot=3,payload=list,loop=yes:5";
  const a = generate(parseName(name));
  const b = generate(parseName(name));
  expect(a).toEqual(b);
  expect(a.files["once.bend"]).toStartWith(`# variant ${name}\n`);
  expect(() => parseName("once:kind=array:5")).toThrow(/setting branches missing/);
  expect(() => parseName("once:kind=tree,branches=2,rot=0,payload=u32,loop=no:5")).toThrow(/kind is one of/);
});

test("a failing variant is shrunk by its settings to the smallest that still fail, and recorded with them", async () => {
  const from = "once:kind=array,branches=4,rot=3,payload=list,loop=yes:5";
  // kind cannot move (a pair holds no Array), branches stops at 3, every other setting goes to its smallest
  const to = "once:kind=array,branches=3,rot=0,payload=u32,loop=no:5";
  const r = await variants(["--variant", from, "--cases", "5"], { VARIANTS_TEST_MUTATE: "1" });
  expect(r.code, r.out).toBe(1);
  expect(r.out).toContain(`FAILED ${from}: diff psum`);
  expect(r.out).toMatch(new RegExp(`^VARIANT FAILED ${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: diff psum; shrunk to ${to}; records: \\S+`, "m"));
  const dir = /^\s*RECORD diff psum: (\S+)$/m.exec(r.out)?.[1];
  expect(dir, r.out).toBeDefined();
  expect(dir!.startsWith(path.join(H, "test", "repros") + path.sep)).toBe(true);
  const rec = JSON.parse(fs.readFileSync(path.join(dir!, "record.json"), "utf8"));
  expect(rec.function).toBe("psum");
  expect(rec.kind).toBe("diff");
  expect(rec.variant).toEqual({
    template: "once",
    settings: { kind: "array", branches: "3", rot: "0", payload: "u32", loop: "no" },
    seed: 5,
    name: to,
    from,
    failure: "diff psum",
  });
  // the record's copy of the core is the shrunk variant's program, as its name writes it
  expect(fs.readFileSync(path.join(dir!, rec.core), "utf8")).toBe(generate(parseName(to)).files["once.bend"]);
  // its input is shrunk too: psum of 0
  expect(rec.input.shrunk.values).toEqual([{ t: "num", v: 0 }]);
  // without the fault, the shrunk variant passes
  const ok = await variants(["--variant", to, "--cases", "5"]);
  expect(ok.code, ok.out).toBe(0);
  expect(ok.out).toContain(`ok ${to}`);
}, 600_000);
