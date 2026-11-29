import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const SBCL = process.env.SBCL && fs.existsSync(process.env.SBCL) ? process.env.SBCL : (Bun.which("sbcl") ?? "sbcl");

let tmpDir = "";
let lisp = "";

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-array-limits-"));
  // arena.bend's fill passes its depth to Array.new as it is
  const res = await emitCl(path.join(ROOT, "test/fixtures/arena.bend"), tmpDir);
  lisp = res.lispPath;
});

afterAll(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Array.new past what the Lisp can allocate signals an error naming Array.new and the depth", async () => {
  // each depth: the message of the error it signals, or what it returned
  const probe = (d: number) => `(format t "~a~%" (handler-case (progn (bend.arena:bend-fill ${d} 0) "returned") (serious-condition (e) (substitute #\\space #\\newline (princ-to-string e)))))`;
  const proc = Bun.spawn([SBCL, "--dynamic-space-size", "2048", "--noinform", "--non-interactive", "--eval", `(handler-bind ((warning #'muffle-warning)) (load (compile-file ${JSON.stringify(lisp)} :verbose nil :print nil)))`, "--eval", `(progn ${probe(64)} ${probe(255)} ${probe(40)} ${probe(3)})`, "--quit"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, err + out).toBe(0);
  const [d64, d255, d40, d3] = out.trim().split("\n");
  for (const [d, line] of [
    [64, d64],
    [255, d255],
    [40, d40],
  ] as const) {
    expect(line, `depth ${d}`).toContain("Array.new");
    expect(line, `depth ${d}`).toContain(`depth ${d}`);
  }
  // 2^40 words is 8 TB: past a 2 GB dynamic space, though under array-total-size-limit
  expect(d3).toBe("returned");
});
