import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";
import { nodeShow } from "../src/ir/dump.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Node, Unit, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { P } from "../src/lower/to-values.ts";
import { mergeLoop, mostReads, MOST } from "../src/pass/merge.ts";
import type { MergeIn } from "../src/pass/merge.ts";

const ops = { pick: (n: Node) => n.$ === "Prim" && n.op === P.if };
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const add = (...args: Node[]): Node => ({ $: "Prim", op: "+", args, ty: U32 });
const jump = (to: number, ...args: Node[]): Node => ({ $: "Jump", to, args, ty: U32 });
const match = (on: Var, zero: Node, other: Node): Extract<Node, { $: "Match" }> => ({
  $: "Match", on: ref(on), ty: zero.ty,
  arms: [{ pat: { k: "lit", value: 0 }, body: zero }, { pat: { k: "default" }, body: other }],
});
const letIn = (v: Var, val: Node, body: Node): Node => ({ $: "Let", v, val, body, ty: body.ty });
const def = (id: string, params: Var[], body: Node): MergeIn => ({ id, params, body });
const throughHelper = (u: Unit, arg: Node, param: Var, body: Node) =>
  mergeLoop(u, [def("entry", [], { ...jump(1, arg), ty: body.ty }), def("helper", [param], body)], 0, ops);

function variableLoop(u: Unit): MergeIn[] {
  const x = fresh(u, "x", U32);
  const p = fresh(u, "p", U32);
  return [def("helper", [p], match(p, ref(p), jump(1, ref(p)))), def("entry", [x], jump(0, ref(x)))];
}

test("merge: substitute a variable argument and renumber a back jump to a non-first entry", () => {
  const u = unitNew();
  const defs = variableLoop(u);
  const x = defs[1]!.params[0]!;
  expect(mergeLoop(u, defs, 1, ops)).toEqual(match(x, ref(x), jump(0, ref(x))));
});

test("merge: a computed Match scrutinee is bound to a fresh variable at the Match", () => {
  const u = unitNew();
  const p = fresh(u, "p", U32);
  const arg = add(lit(1), lit(2));
  const merged = throughHelper(u, arg, p, match(p, lit(3), jump(0)));
  if (merged?.$ !== "Let") throw new Error("expected a Let around the Match");
  expect(merged.v.id).not.toBe(p.id);
  expect(merged.val).toEqual(arg);
  expect(merged.body).toEqual(match(merged.v, lit(3), jump(0)));
});

test("merge: exclusive arms each get a copy of the argument with a distinct binder", () => {
  const u = unitNew();
  const x = fresh(u, "x", U32);
  const p = fresh(u, "p", U32);
  const tmp = fresh(u, "tmp", U32);
  const arg = letIn(tmp, lit(7), ref(tmp));
  const selector = fresh(u, "selector", U32);
  const body = match(selector, ref(p), ref(p));
  expect(mostReads(body, p, ops)).toBe(1);
  const merged = mergeLoop(u, [def("entry", [x], jump(1, ref(x), arg)), def("helper", [selector, p], body)], 0, ops);
  if (merged?.$ !== "Match") throw new Error("expected the helper's Match");
  const left = merged.arms[0]!.body;
  const right = merged.arms[1]!.body;
  if (left.$ !== "Let" || right.$ !== "Let") throw new Error("expected a copy of the argument in each arm");
  expect(left.v.id).not.toBe(right.v.id);
  expect(merged).toEqual(match(x, letIn(left.v, lit(7), ref(left.v)), letIn(right.v, lit(7), ref(right.v))));
});

test("merge: a computed argument read twice on one path prevents merging", () => {
  const u = unitNew();
  const p = fresh(u, "p", U32);
  const body = match(p, ref(p), lit(0));
  expect(mostReads(body, p, ops)).toBe(2);
  expect(throughHelper(u, add(lit(1), lit(2)), p, body)).toBeNull();
});

test("merge: one read inside a lambda prevents substituting a computed argument", () => {
  const u = unitNew();
  const p = fresh(u, "p", U32);
  const x = fresh(u, "x", U32);
  const body: Node = { $: "Lam", params: [x], body: ref(p), ty: { k: "fn", params: [U32], ret: U32 } };
  expect(mostReads(body, p, ops)).toBe(2);
  expect(throughHelper(u, add(lit(1), lit(2)), p, body)).toBeNull();
});

test("merge: a computed argument is dropped when its parameter is never read", () => {
  const u = unitNew();
  const p = fresh(u, "p", U32);
  expect(throughHelper(u, add(lit(1), lit(2)), p, jump(0))).toEqual(jump(0));
});

test("merge: three defs can run from an entry they all return to", () => {
  const u = unitNew();
  const a = fresh(u, "a", U32);
  const b = fresh(u, "b", U32);
  const c = fresh(u, "c", U32);
  const defs = [def("a", [a], jump(1, ref(a))), def("b", [b], jump(2, ref(b))), def("c", [c], match(c, lit(0), jump(0, ref(c))))];
  expect(mergeLoop(u, defs, 0, ops)).toEqual(match(a, lit(0), jump(0, ref(a))));
});

test("merge: a cycle that does not return to the entry prevents merging", () => {
  const u = unitNew();
  const b = fresh(u, "b", U32);
  const defs = [def("a", [], jump(1, lit(0))), def("b", [b], match(b, jump(1, ref(b)), jump(2))), def("c", [], jump(0))];
  expect(mergeLoop(u, defs, 0, ops)).toBeNull();
});

test("merge: at most MOST helper bodies can be inlined", () => {
  const chain = (helpers: number) => Array.from({ length: helpers + 1 }, (_, i) =>
    def("d" + i, [], jump(i === helpers ? 0 : i + 1)),
  );
  expect(mergeLoop(unitNew(), chain(MOST), 0, ops)).toEqual(jump(0));
  expect(mergeLoop(unitNew(), chain(MOST + 1), 0, ops)).toBeNull();
});

test("merge: the input bodies are unchanged after substitution and jump renumbering", () => {
  const u = unitNew();
  const defs = variableLoop(u);
  const before = defs.map((d) => nodeShow(d.body));
  expect(mergeLoop(u, defs, 1, ops)).not.toBeNull();
  expect(defs.map((d) => nodeShow(d.body))).toEqual(before);
});

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "merge.bend");
describe("merge fixture", () => {
  let tmp = "";
  let lisp = "";
  let report: string[];
  let lispPath: string;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-merge-"));
    ({ lispPath, report } = await emitCl(FIXTURE, tmp, undefined, { report: ["loop"] }));
    lisp = fs.readFileSync(lispPath, "utf8");
  });
  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  function defun(name: string): string {
    const start = lisp.indexOf("(defun " + name + " ");
    if (start < 0) throw new Error("missing defun " + name);
    const end = lisp.indexOf("\n(defun ", start + 1);
    return lisp.slice(start, end < 0 ? undefined : end);
  }

  function run(args: string[]): string {
    const r = Bun.spawnSync(args, { env: { ...process.env, BEND_NO_TELEMETRY: "1" }, timeout: 30_000 });
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString().trim();
  }

  test("the prefix entry runs one cursor loop and the helper calls it", () => {
    expect(report).toContain("loop prefix.go [$prefix_go]: applied, it runs alone the loop it was in with prefix.go.if");
    const cursor = defun("$prefix_go").match(/\((\$prefix_go\$cur\w+) /)?.[1];
    if (!cursor) throw new Error("missing prefix cursor call");
    expect(defun(cursor).match(/^ +:loop$/gm)).toHaveLength(1);
    expect(defun(cursor)).not.toContain("$pc");
    expect(defun("$prefix_go_if")).toContain("($prefix_go ");
    expect(defun("$prefix_go_if")).not.toContain(":loop");
  });

  test("an overflowing argument is evaluated only on the arm that reads it", () => {
    expect(report).toContain("loop need.go [$need_go]: applied, it runs alone the loop it was in with need.step");
    const version = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
    const toolchain = path.join(os.homedir(), "projects/.toolchains/bend-" + version, "bin/bend");
    const bend = process.env.BEND ?? (fs.existsSync(toolchain) ? toolchain : "bend");
    const sbcl = run(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
    const bendResult = run([bend, FIXTURE]);
    expect(bendResult).toBe("7n");
    const lispResult = run([sbcl, "--noinform", "--non-interactive", "--load", lispPath,
      "--eval", '(format t "~D~%" (bend.merge:main))',
      "--eval", '(assert (search "a Nat past the largest immediate" (handler-case (progn (bend.merge::$need_go 2 60) "no signal") (error (e) (princ-to-string e)))))',
    ]);
    expect(lispResult).toBe(bendResult.slice(0, -1));
  }, 30_000);

  test("outside calls to both defs keep the program-counter loop", () => {
    expect(report).toContain("loop both.even [$both_even]: declined: bodies call more than one def of its loop");
    expect(report).toContain("loop both.odd [$both_odd]: declined: bodies call more than one def of its loop");
    expect(defun("$both_even")).toContain("(cl:ecase $pc");
  });

  test("the helper's two reads prevent the called entry from running alone", () => {
    // only twice.go was tried: the line does not say that twice.step could not
    expect(report).toContain("loop twice.go [$twice_go]: declined: the one def of its loop that bodies call, twice.go, cannot run the loop alone");
    expect(report).toContain("loop twice.step [$twice_step]: declined: the one def of its loop that bodies call, twice.go, cannot run the loop alone");
  });

  test("what one def passed the other each round is the accumulator of the loop the one runs: computed in the round", () => {
    expect(report).toContain("loop late.go [$late_go]: applied, it runs alone the loop it was in with late.step");
    expect(defun("$late_go")).not.toContain("make-bthunk");
    const sbcl = run(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
    // a thunk a round, read at the end, is a million thunks deep and exhausts the default stack
    expect(run([sbcl, "--noinform", "--non-interactive", "--load", lispPath, "--eval", '(format t "~D~%" (bend.merge:late 1000000))'])).toBe("999999");
  }, 30_000);
});
