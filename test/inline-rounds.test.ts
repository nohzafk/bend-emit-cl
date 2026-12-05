import { defBody, requireDef } from "./def-text.ts";
import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { C } from "../src/context.ts";
import { emitCl } from "../src/emit-cl.ts";
import { barredCallsIn } from "../src/codegen/print-def.ts";
import type { Node, Of } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { file_new } from "../src/report.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "rounds.bend");

test("notinline selects real calls in IR order, including loop pieces and frame holes", () => {
  const prev = { fns: C.INLINE_FNS, all: C.INLINE_ALL, image: C.IMAGE, fl: C.FL };
  C.FL = file_new({ tlds: {}, ctrs: {}, order: [], hols: 0, tmps: {} });
  C.IMAGE = null;
  C.INLINE_ALL = new Set(["$a", "$b", "$late", "$self", "$saved"]);
  C.INLINE_FNS = new Set(["$a", "$b"]);
  const saved = { id: 0, hint: "$saved", ty: U32 };
  const r = { id: 1, hint: "$r", ty: U32 };
  const arg: Node = { $: "Var", v: saved, ty: U32 };
  const call = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: U32 });
  const jump: Of<"Jump"> = { $: "Jump", to: 0, args: [call("a", call("ordinary"))], ty: U32 };
  const loop: Of<"Loop"> = { $: "Loop", entry: 0, inits: [arg], arms: [{ params: [{ v: saved }], body: jump }], ty: U32 };
  const framed: Node = {
    ...loop,
    arms: [{ ...loop.arms[0]!, body: { ...jump, frame: 0 } }],
    frames: { r, sites: [{ saved: [saved], hole: call("self", call("b", call("a", arg))) }] },
  };
  const buffered: Node = {
    ...loop,
    arms: [{ ...loop.arms[0]!, body: { ...jump, pieces: [{ char: true, e: call("late", { $: "Lam", params: [saved], body: call("b"), ty: U32 }) }] } }],
    buffer: true,
  };
  try {
    expect(barredCallsIn(framed, false)).toEqual(["$self"]);
    expect(barredCallsIn(framed, true)).toEqual(["$a", "$self", "$b"]);
    expect(barredCallsIn(buffered, false)).toEqual(["$late"]);
    expect(barredCallsIn(buffered, true)).toEqual(["$late", "$b", "$a"]);
    expect(barredCallsIn({ ...loop, arms: [{ ...loop.arms[0]!, body: { ...jump, args: [arg] } }] }, true)).toEqual([]);
  } finally {
    C.INLINE_FNS = prev.fns;
    C.INLINE_ALL = prev.all;
    C.IMAGE = prev.image;
    C.FL = prev.fl;
  }
});

describe("rounds fixture", () => {
  let tmp = "";
  let lispPath: string;
  let lisp: string;

  beforeAll(async () => {
    const variants = path.join(ROOT, ".variants");
    fs.mkdirSync(variants, { recursive: true });
    tmp = fs.mkdtempSync(path.join(variants, "rounds-test-"));
    ({ lispPath } = await emitCl(FIXTURE, tmp));
    lisp = fs.readFileSync(lispPath, "utf8");
  });
  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const defun = (name: string) => requireDef(lisp, name);

  test("the every-round helper has a saved expansion and the loop names it", () => {
    const helper = defun("$every_step");
    expect(helper.inline).toBe(true);
    expect(helper.kept).toBe(true);
    expect(defBody(lisp, "$every_go")).toContain("(declare (inline $every_step))");
  });

  test("the conditional helper has no saved expansion and the loop names none", () => {
    expect(defBody(lisp, "$sometimes_go")).not.toContain("(declare (inline");
    expect(defun("$sometimes_step").inline).toBe(false);
    expect(defun("$sometimes_step").kept).toBe(false);
  });

  test("a string that spells a later call gets no notinline declaration", () => {
    const literal = defun("$literal");
    const later = defun("$later");
    expect(defBody(lisp, "$literal")).toContain('"($later 1)"');
    expect(defBody(lisp, "$literal")).not.toContain("(declare (notinline $later))");
    expect(later.inline).toBe(true);
    expect(literal.end).toBeLessThan(later.formStart);
  });

  function inlineNames(name: string): string[] {
    const names = defBody(lisp, name).match(/\(declare \(inline ([^)]+)\)\)/)?.[1];
    return names?.split(/\s+/).sort() ?? [];
  }

  test("the split sum loop names all three state step twins", () => {
    expect(inlineNames("$sum_go$tp1")).toEqual(["$sum_a$tr0", "$sum_b$tr0", "$sum_c$tr0"]);
  });

  test("the U32 loop names all four state steps, including the default", () => {
    expect(inlineNames("$word_go")).toEqual(["$word_a", "$word_b", "$word_c", "$word_d"]);
  });

  test("SBCL compiles without warnings and agrees with Bend on the rounds and array gather", () => {
    const sbcl = Bun.spawnSync(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
    expect(sbcl.exitCode, sbcl.stderr.toString()).toBe(0);
    const args = [sbcl.stdout.toString().trim(), "--noinform", "--non-interactive"];
    const fasl = path.join(tmp, "rounds.fasl");
    const compiled = Bun.spawnSync([...args, "--eval", "(multiple-value-bind (fasl warnings failure) (compile-file " + JSON.stringify(lispPath) + " :output-file " + JSON.stringify(fasl) + ")" + " (declare (ignore fasl)) (when (or warnings failure) (sb-ext:exit :code 1)))"], { timeout: 30_000 });
    expect(compiled.exitCode, compiled.stderr.toString()).toBe(0);
    expect(compiled.stderr.toString()).not.toMatch(/\b(?:STYLE-)?WARNING\b/);

    // Compile-file installs macros; load in a fresh image to avoid redefining them.
    const r = Bun.spawnSync(
      [
        ...args,
        "--load",
        fasl,
        "--eval",
        '(progn (format t "~&RESULT ~D ~D ~D ~D ~D~%"' +
          " (bend.rounds:every-step 8) (bend.rounds:sometimes-step 8)" +
          " (bend.rounds:every-go 3 8) (bend.rounds:sometimes-go 3 0 8) (bend.rounds:gathered 8))" +
          ' (format t "~&STATES ~D ~D ~D ~D ~D ~D ~D ~D~%"' +
          " (bend.rounds:sum-run 1 8) (bend.rounds:sum-run 2 8) (bend.rounds:sum-run 3 8)" +
          " (bend.rounds:word-go 1 0 8) (bend.rounds:word-go 1 1 8) (bend.rounds:word-go 1 2 8)" +
          " (bend.rounds:word-go 1 3 8) (bend.rounds:word-go 4 0 8)))",
      ],
      { timeout: 30_000 },
    );
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    expect(r.stderr.toString()).not.toMatch(/\b(?:STYLE-)?WARNING\b/);
    // Bend outputs for the same calls, in order.
    expect(r.stdout.toString().trim().split("\n").slice(-2)).toEqual(["RESULT 61820205 61865468 31098253 2648217091 17", "STATES 61820205 1193464937 33244494 61820208 61820209 61820210 61820211 1817733610"]);
  }, 30_000);
});
