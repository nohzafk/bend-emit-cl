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

test("threads that force one thunk at once all get one value, and none calls a cleared function", async () => {
  const proc = Bun.spawn([SBCL, "--script", path.join(ROOT, "test/fixtures/thunk-race.lisp"), path.join(tmpDir, "runtime.lisp")], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(out.trim().split("\n").at(-1), err + out).toBe("rounds 2000 threads 12 thunks 16 errors 0 wrong 0 apart 0");
  expect(code).toBe(0);
}, 120_000);
