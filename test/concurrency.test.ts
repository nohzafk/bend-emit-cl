import { defBody, defText } from "./def-text.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const SBCL = process.env.SBCL && fs.existsSync(process.env.SBCL) ? process.env.SBCL : (Bun.which("sbcl") ?? "sbcl");

let tmpDir = "";

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-concurrency-"));
  const proc = Bun.spawn(["bun", path.join(ROOT, "src/emit-cl.ts"), "--image", path.join(ROOT, "test/fixtures/image/image.json"), tmpDir], { stdout: "pipe", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(err);
});

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("threads that read one unflattened concatenation at once all read its string", async () => {
  const proc = Bun.spawn([SBCL, "--script", path.join(ROOT, "test/fixtures/rope-race.lisp"), path.join(tmpDir, "runtime.lisp")], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(out.trim().split("\n").at(-1), err + out).toBe("rounds 3000 threads 12 errors 0 wrong 0");
  expect(code).toBe(0);
}, 120_000);

test("threads that force one thunk at once all get one value, and its function runs once, also when it signals", async () => {
  const proc = Bun.spawn([SBCL, "--script", path.join(ROOT, "test/fixtures/thunk-race.lisp"), path.join(tmpDir, "runtime.lisp")], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(out.trim().split("\n").slice(-4), err + out).toEqual([
    "rounds 2000 threads 12 thunks 16 errors 0 wrong 0 apart 0 again 0",
    "failing thunks 3200 forces 41600 signalled 41600 again 0",
    "own signalled",
    "marker INTERNAL",
  ]);
  expect(code).toBe(0);
}, 120_000);

test("closures that share one computed value, each called once on its own thread, all answer as Bend does", async () => {
  const dir = path.join(tmpDir, "share");
  const emit = Bun.spawn(["bun", path.join(ROOT, "src/emit-cl.ts"), path.join(ROOT, "test/fixtures/thunk_share.bend"), dir], { stdout: "pipe", stderr: "pipe" });
  const [emitErr, emitCode] = await Promise.all([new Response(emit.stderr).text(), emit.exited]);
  expect(emitCode, emitErr).toBe(0);
  const lisp = fs.readFileSync(path.join(dir, "thunk_share.lisp"), "utf8");
  // Each caller reads the updated cell or array before passing its field to share.
  expect(lisp).toContain("($share _c_0 ($e_w ($slow _n_0 ($e_bump _o_0))))");
  expect(lisp).toContain("($share _c_0 ($a_w ($slowa _n_0 ($a_bump _a_0))))");
  const share = defBody(lisp, "$share");
  expect(defText(lisp, "$share").split("\n")[0]).toContain("($1 bend-u32)");
  expect(share).not.toContain("(type bend-u32 $1)");
  // the closure is the value of a list cell, made in the round and linked forward: no frame saves x
  expect(share).toContain("(collect-loop ($0 $1)");
  expect(share).toContain("(collect (lambda ");
  expect(share).not.toContain("(frame-loop ");
  expect(share).not.toMatch(/\b(?:make-bthunk|bforce|bpass|beager)\b/);
  const proc = Bun.spawn([SBCL, "--script", path.join(ROOT, "test/fixtures/thunk-share.lisp"), path.join(dir, "thunk_share.lisp"), dir + "/"], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(out.trim().split("\n").slice(-2), err + out).toEqual([
    "cells rounds 300 threads 8 errors 0 wrong 0",
    "arrays rounds 300 threads 8 errors 0 wrong 0",
  ]);
  expect(code).toBe(0);
}, 120_000);
