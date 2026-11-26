// Two runs of test/conformance.ts at once, on two cores of one directory: each writes its
// bend driver into that directory (so the core's imports resolve), and neither may run the
// other's. The two cores have a function of the same name that answers differently, so a
// run that ran the other's driver reports a difference. test.sh runs fixtures at once.
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
let dir = "";
let retryDir = "";

const core = (k: number) => `import Base

def f(n: Nat) -> Nat:
  (n + ${k}n : Nat)
`;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-concurrent-")));
  fs.writeFileSync(path.join(dir, "one.bend"), core(1));
  fs.writeFileSync(path.join(dir, "two.bend"), core(2));
});

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  if (retryDir) fs.rmSync(retryDir, { recursive: true, force: true });
});

test("case retries and witnesses report by case index rather than completion", async () => {
  retryDir = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-retry-"));
  const file = path.join(retryDir, "retry.bend");
  const bend = path.join(retryDir, "scripted-bend");
  fs.writeFileSync(file, "import Base\n\ndef f(n: Nat) -> U32:\n  7\n");
  // Script the reference lane, using a real core and Lisp lane. The full and
  // per-function drivers have the same shape. bend run fails on the whole file and
  // never answers the function; the native build of either builds and fails when run.
  // So each case is left to its witness, and bend run is not asked case by case.
  fs.writeFileSync(bend, String.raw`#!${process.execPath}
import * as fs from "node:fs";
const [, , file, , bin] = process.argv;
const calls = [...fs.readFileSync(file, "utf8").matchAll(/K\.f\(([^)]+)\)/g)].map(m => m[1]);
const log = (s) => fs.appendFileSync(process.env.CASE_LOG, s + "\n");
const args = process.env.CASE_LOG + ".args";
if (calls.length === 2) {
  if (!fs.existsSync(args)) {
    fs.writeFileSync(args, JSON.stringify(calls));
    console.error("whole file failed");
    process.exit(1);
  }
  if (bin) {
    fs.writeFileSync(bin, "#!/bin/sh\necho native-whole >> \"$CASE_LOG\"\nexit 1\n", { mode: 0o755 });
    process.exit(0);
  }
  log("function started");
  await Bun.sleep(1600);
  log("function answered");
  console.log("Out{[7, 7]}");
  process.exit(0);
}
const j = JSON.parse(fs.readFileSync(args, "utf8")).indexOf(calls[0]);
if (j < 0) throw new Error("unexpected case in " + file);
if (bin) {
  log("build " + j + " " + bin);
  fs.writeFileSync(bin, "#!/bin/sh\n" + (j === 0 ? "sleep 0.4\n" : "") +
    "echo witness-" + j + " >> \"$CASE_LOG\"\nprintf '%s\\n' 'Out{[7]}'\n", { mode: 0o755 });
  process.exit(0);
}
if (j === 0) await Bun.sleep(400);
log("interpreter " + j);
console.error("case " + j + " failed");
process.exit(1);
`, { mode: 0o755 });

  const run = async (jobs: number) => {
    const log = path.join(retryDir, "cases-" + jobs);
    const p = Bun.spawn([process.execPath, path.join(ROOT, "test/conformance.ts"), file,
      "--no-record", "--cases", "2", "--timeout", "5", "--fn-timeout", "0.8", "--case-jobs", String(jobs)], {
      env: { ...process.env, BEND: bend, CASE_LOG: log }, stdout: "pipe", stderr: "pipe", timeout: 15_000,
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(err).toBe("");
    if (code !== 0) throw new Error(out);
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(lines.filter((l) => l.startsWith("function"))).toEqual(["function started"]);
    expect(lines.filter((l) => l.startsWith("interpreter"))).toEqual([]);
    // the native build of the whole file, then of the function
    expect(lines.filter((l) => l === "native-whole").length).toBe(2);
    expect(lines.filter((l) => l.startsWith("witness-"))).toEqual(jobs === 1 ? ["witness-0", "witness-1"] : ["witness-1", "witness-0"]);
    const bins = lines.filter((l) => l.startsWith("build ")).map((l) => l.slice("build 0 ".length));
    expect(new Set(bins).size).toBe(2);
    expect(bins.some((bin) => fs.existsSync(bin))).toBe(false);
    expect(fs.readdirSync(retryDir).filter((f) => f.startsWith("_conform_"))).toEqual([]);
    return out.replace(/\d+ ms/g, "N ms");
  };
  const serial = await run(1);
  expect(serial).toContain("NOT RUN by bend: f: 2/2 cases (");
  expect(serial).toContain("equal: 2 cases; 0 not run; 2 of the equal against bend's native build");
  expect(await run(2)).toBe(serial);
}, 30_000);

test("two conformance runs on cores of one directory at once: both equal, no driver left", async () => {
  const runs = ["one", "two"].map((c) => {
    const p = Bun.spawn(["bun", path.join(ROOT, "test/conformance.ts"), path.join(dir, `${c}.bend`), "--cases", "15", "--seed", "1", "--no-record"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    return Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  });
  const done = await Promise.all(runs);
  for (const [code, out, err] of done) {
    expect(out + err).not.toContain("DIFF");
    expect(out).toContain("equal: 15 cases, byte for byte");
    expect(code).toBe(0);
  }
  expect(fs.readdirSync(dir).sort()).toEqual(["one.bend", "two.bend"]);
}, 120_000);
