import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const VARIANTS = path.join(ROOT, ".variants");

async function compare(build: string, scriptedLisp: "values" | "timeout", flags: string[] = [], nativeCaseSecs = "0.4", limit = 2_800) {
  fs.mkdirSync(VARIANTS, { recursive: true });
  const dir = fs.mkdtempSync(path.join(VARIANTS, "retry-"));
  try {
    const core = path.join(dir, "core.bend");
    const bend = path.join(dir, "bend");
    const sbcl = path.join(dir, "sbcl");
    const log = path.join(dir, "builds");
    fs.writeFileSync(core, "import Base\n\ndef f(n: U32) -> U32:\n  7\n");
    fs.writeFileSync(
      bend,
      `#!${process.execPath}\n` +
        String.raw`
import * as fs from "node:fs";
const [, , file, , bin] = process.argv;
const ids = [...fs.readFileSync(file, "utf8").matchAll(/^def c0_(\d+)\(/gm)].map(m => Number(m[1]));
const previous = fs.existsSync(process.env.CASE_LOG) ? fs.readFileSync(process.env.CASE_LOG, "utf8").split("\n") : [];
fs.appendFileSync(process.env.CASE_LOG, ids.join(",") + "\n");
const executable = body => fs.writeFileSync(bin, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
` +
        build,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      sbcl,
      `#!${process.execPath}\n` +
        String.raw`
import * as fs from "node:fs";
const source = fs.readFileSync(process.argv.at(-1), "utf8");
const limit = Number(source.match(/sb-ext:with-timeout ([0-9.]+)/)?.[1]);
if (!limit) process.exit(1);
if (limit <= 0.5 && process.env.SCRIPTED_LISP === "timeout") console.error(";; bend-emit-cl case timeout 0 0");
if (limit > 0.5) fs.appendFileSync(process.env.CASE_LOG + ".retry", limit + "\n");
console.log(limit > 0.5 ? "Out{[7]}" : process.env.SCRIPTED_LISP === "timeout"
  ? "Out{[<lisp: timeout>, 7, 7, 7, 7, 7]}" : "Out{[7, 7, 7, 7, 7, 7]}");
`,
      { mode: 0o755 },
    );
    const p = Bun.spawn([process.execPath, path.join(ROOT, "test/conformance.ts"), core, "--no-record", "--cases", "6", ...flags], {
      env: { ...process.env, BEND: bend, SBCL: sbcl, CASE_LOG: log, SCRIPTED_LISP: scriptedLisp, CONFORM_NATIVE_CASE_SECS: nativeCaseSecs, CONFORM_LISP_CASE_SECS: "0.5" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: limit,
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (err || code === 143 || !fs.existsSync(log)) throw new Error(`exit ${code}\n${err}\n${out}`);
    const retryLog = log + ".retry";
    const retries = fs.existsSync(retryLog) ? fs.readFileSync(retryLog, "utf8").trim().split("\n").map(Number) : [];
    return { code, out, retries, builds: fs.readFileSync(log, "utf8").trim().split("\n") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const whole = "0,1,2,3,4,5";
const nativeWaits = (out: string) => out.match(/^WAITED .*: bend's native build, f\b/gm) ?? [];

test("a successful arity split part still differs after the wait cap", async () => {
  const r = await compare(
    `
if (ids.length === 6) { console.error("an arity over 247"); process.exit(1); }
executable(ids.join(",") === "0,1,2" ? "echo 'Out{[7, 99, 7]}'" : "exec sleep 12");
`,
    "values",
    ["--fn-timeout", "1", "--case-jobs", "1"],
    "0.4",
    5_600,
  );
  expect(r.code).toBe(1);
  expect(r.builds).toEqual([whole, "0,1,2", "3,4,5", "3"]);
  expect(nativeWaits(r.out)).toHaveLength(2);
  expect(r.out).toContain("native: 99");
  expect(r.out).toMatch(/6 cases, 2 equal, 1 differ, 3 not run, 0 limit/);
}, 6_000);

test("a witness that waited without working is not evidence for a Lisp retry", async () => {
  // 0.4 s of wall time and none of the processor: eight times the wall time would pass the retry's floor
  const r = await compare(
    `
executable(ids.length === 1 ? "sleep 0.4; echo 'Out{[7]}'" : "echo 'Out{[7, 7, 7, 7, 7, 7]}'");
`,
    "timeout",
    [],
    "2",
  );
  expect(r.builds).toEqual([whole, "0"]);
  expect(r.retries).toEqual([]);
  expect(r.out).toContain("LIMIT WHERE BEND'S NATIVE BUILD ANSWERS f");
  expect(r.code).toBe(1);
}, 3_000);

test("retry timing reuses the witness and cannot race two outstanding native waits", async () => {
  const r = await compare(
    `
executable(ids.length !== 1 ? "exit 1"
  : ids[0] === 0 && !previous.includes("0") ? "echo 'Out{[7]}'" : "exec sleep 12");
`,
    "timeout",
    ["--case-jobs", "6"],
  );
  expect(nativeWaits(r.out)).toHaveLength(2);
  expect(r.builds.filter((id) => id === "0")).toEqual(["0"]);
  expect(r.retries).toEqual([]);
  expect(r.code).toBe(1);
}, 3_000);

test("a failed timing run is not evidence for a Lisp retry", async () => {
  const r = await compare(
    `
executable(ids.length === 1 ? "exit 143" : "echo 'Out{[7, 7, 7, 7, 7, 7]}'");
`,
    "timeout",
  );
  expect(r.builds).toEqual([whole, "0"]);
  expect(r.retries).toEqual([]);
  expect(r.out).toContain("LIMIT WHERE BEND'S NATIVE BUILD ANSWERS f");
  expect(r.code).toBe(1);
}, 3_000);

test("a timed out timing run supports a fractional Lisp retry", async () => {
  const r = await compare(
    `
executable(ids.length === 1 ? "exec sleep 12" : "echo 'Out{[7, 7, 7, 7, 7, 7]}'");
`,
    "timeout",
  );
  expect(r.builds).toEqual([whole, "0"]);
  expect(nativeWaits(r.out)).toHaveLength(1);
  expect(r.retries).toEqual([3.2]);
  expect(r.code).toBe(0);
}, 3_000);
