import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const VARIANTS = path.join(ROOT, ".variants");

async function conformance(core: string, build: string, flags: string[] = []) {
  fs.mkdirSync(VARIANTS, { recursive: true });
  const dir = fs.mkdtempSync(path.join(VARIANTS, "waits-"));
  try {
    const file = path.join(dir, "waits.bend");
    const bend = path.join(dir, "scripted-bend");
    const log = path.join(dir, "builds");
    fs.writeFileSync(file, `import Base\n\n${core}`);
    fs.writeFileSync(
      bend,
      `#!${process.execPath}\n` +
        String.raw`
import * as fs from "node:fs";
const [, , file, flag, bin] = process.argv;
if (flag !== "-o") process.exit(1);
const calls = [...fs.readFileSync(file, "utf8").matchAll(/K\.(\w+)\(/g)].map(m => m[1]);
fs.appendFileSync(process.env.CASE_LOG, calls.length + "\n");
const executable = body => fs.writeFileSync(bin, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
` +
        build,
      { mode: 0o755 },
    );
    const p = Bun.spawn([process.execPath, path.join(ROOT, "test/conformance.ts"), file, "--no-record", "--cases", "6", ...flags], {
      env: { ...process.env, BEND: bend, CASE_LOG: log, CONFORM_NATIVE_CASE_SECS: "0.5", CONFORM_LISP_CASE_SECS: "0.5" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 14_000,
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (err || code === 143 || !fs.existsSync(log)) throw new Error(`exit ${code}\n${err}\n${out}`);
    return { code, out, builds: fs.readFileSync(log, "utf8").trim().split("\n") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const quick = "def f(n: U32) -> U32:\n  7\n";

for (const wholeWaits of [false, true]) {
  test(`native witness cap ${wholeWaits ? "includes the function's wait" : "holds across concurrent witnesses"}`, async () => {
    const result = await conformance(quick, `executable(calls.length === 6 && ${!wholeWaits} ? "exit 1" : "exec sleep 60");`, ["--fn-timeout", "0.3", "--case-jobs", "6"]);
    expect(result.out.match(/^WAITED .*: bend's native build, f\b/gm)).toHaveLength(2);
    expect(result.builds).toEqual(wholeWaits ? ["6", "1"] : ["6", "1", "1"]);
    expect(result.out).toContain(`NOT ASKED after 2 waits: bend's native build, f: ${wholeWaits ? 5 : 4} cases`);
    expect(result.out).toMatch(/^summary .*; 6 cases, 0 equal, 0 differ, 6 not run, 0 limit/gm);
    expect(result.code).toBe(0);
  }, 15_000);
}

test("the Lisp skips only the rest of its slow function after two waits", async () => {
  const { code, out } = await conformance(
    `@unsafe
def slow(n: U32) -> U32:
  slow(n)

def quick(n: U32) -> U32:
  7
`,
    String.raw`
const rows = Map.groupBy(calls, name => name);
const answer = [...rows].map(([name, calls]) => "[" + calls.map(() => name === "quick" ? 7 : 0).join(", ") + "]");
executable("echo 'Out{" + answer.join(", ") + "}'");
`,
  );
  expect(out.match(/^WAITED .*: the Lisp, slow\b/gm)).toHaveLength(2);
  expect(out).not.toContain("LISP RETRY");
  expect(out).toContain("NOT ASKED after 2 waits: the Lisp, slow: 4 cases");
  expect(out).toMatch(/^summary .*; 12 cases, 6 equal, 2 differ, 4 not run, 0 limit/gm);
  expect(code).toBe(1);
}, 15_000);
