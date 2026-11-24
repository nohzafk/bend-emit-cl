import "./setup-env.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Node } from "../src/ir/node.ts";
import { NAT } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { bounded, fuelOf } from "../src/pass/bounded.ts";
import type { BoundedDef } from "../src/pass/bounded.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURE = path.join(import.meta.dir, "fixtures", "bounded.bend");
const CLI = path.join(ROOT, "src", "emit-cl.ts");
const MODES = ["on", "off"] as const;
type Mode = typeof MODES[number];
type Arg = number | boolean;
type Row = [args: Arg[], expected: number];

// A Bend driver calls each case with these inputs and returns its results, including both pair components.
// The driver is built with `bend driver.bend -o driver`: Bend's interpreter can run out of stack at depth 256.
const ROWS: Record<string, Row[]> = {
  a: [[[2], 227], [[4294967295], 4294967280]],
  b: [[[3, 0], 3], [[3, 5], 940]],
  c: [[[4, false], 260], [[4, true], 261]],
  d: [[[5, false], 13], [[5, true], 12]],
  e: [[[0], 31], [[6], 223]],
  f: [[[0, 7], 17], [[6, 7], 21]],
  h: [[[11, 2, false], 126], [[3, 0, true], 14]],
  i: [[[false, 8], 2870404916], [[true, 8], 1160168967]],
  j: [[[], 128000]],
  k: [[[3], 13], [[7], 17]],
  l: [[[3], 14], [[7], 18]],
  m: [[[], 19]],
  n: [[[3], 24], [[7], 56]],
  o: [[[], 128756]],
};
const PAIRS = [[0, 35, 24], [9, 116, 267]] as const;
const MAIN = 2870663931;
const CAP = "bend: a Nat past the largest immediate 2^48-1";
const ALLOC = "more than this Lisp can allocate";

const call = (fn: string, args: readonly Arg[]) =>
  `(bend.bounded:${fn}${args.map((x) => x === true ? " t" : x === false ? " nil" : " " + x).join("")})`;
const signals = (form: string, text: string) =>
  `(assert (search ${JSON.stringify(text)} (handler-case (progn ${form} "no signal") (error (e) (princ-to-string e)))) () "expected ${text} from ~a" ${JSON.stringify(form)})`;

const defunStart = (name: string) => "\n(defun " + name + " ";
function defun(lisp: string, name: string): string {
  const start = lisp.indexOf(defunStart(name));
  if (start < 0) throw new Error("missing defun " + name);
  const end = lisp.indexOf("\n(", start + 1);
  return lisp.slice(start, end < 0 ? lisp.length : end);
}

describe("bounded recursion", () => {
  let tmp = "";
  let sbclArgs: string[];
  const variants = {} as Record<Mode, { fasl: string; lisp: string; report: string }>;

  beforeAll(() => {
    const sbcl = Bun.spawnSync(["sh", path.join(ROOT, "tools/check-sbcl.sh")]);
    expect(sbcl.exitCode, sbcl.stderr.toString()).toBe(0);
    sbclArgs = [sbcl.stdout.toString().trim(), "--noinform", "--non-interactive"];
    const dir = path.join(ROOT, ".variants");
    fs.mkdirSync(dir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(dir, "bounded-test-"));
    for (const mode of MODES) {
      const out = path.join(tmp, mode);
      const r = Bun.spawnSync(["bun", CLI, FIXTURE, out, "--report", "frames"], {
        env: { ...process.env, BEND_EMIT_BOUNDED: mode === "on" ? "1" : "0", BEND_NO_TELEMETRY: "1" },
      });
      expect(r.exitCode, r.stderr.toString()).toBe(0);
      const src = path.join(out, "bounded.lisp");
      const c = Bun.spawnSync([...sbclArgs, "--eval", `(compile-file ${JSON.stringify(src)} :verbose nil :print nil)`], { timeout: 120_000 });
      const text = c.stdout.toString() + c.stderr.toString();
      expect(c.exitCode, text).toBe(0);
      expect(text, text).not.toMatch(/caught (?:STYLE-)?(?:WARNING|ERROR)/);
      variants[mode] = { fasl: path.join(out, "bounded.fasl"), lisp: fs.readFileSync(src, "utf8"), report: r.stdout.toString() };
    }
  }, 300_000);

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  const body = (mode: Mode, name: string) => defun(variants[mode].lisp, name);
  const caller = (mode: Mode, letter: string) => body(mode, "$case_" + letter);
  const noTwin = (mode: Mode, name: string) =>
    expect(variants[mode].lisp.includes(defunStart(name + "$st")), `${mode}: ${name}$st`).toBe(false);
  const frameLoop = (mode: Mode, name: string) => expect(body(mode, name)).toContain("(cl:prog (($k nil)");
  const calls = (code: string, name: string) => code.split("(" + name + " ").length - 1;
  function twin(name: string, selfCalls: number): string {
    for (const mode of MODES) frameLoop(mode, name);
    noTwin("off", name);
    const code = body("on", name + "$st");
    expect(code).not.toContain("cl:prog");
    expect(code).not.toContain("$k");
    expect(calls(code, name + "$st")).toBe(selfCalls);
    expect(calls(code, name)).toBe(0);
    return code;
  }

  function run(mode: Mode, asserts: readonly string[]) {
    const r = Bun.spawnSync([...sbclArgs, "--load", variants[mode].fasl, "--eval", `(progn ${asserts.join("\n")})`], { timeout: 60_000 });
    expect(r.exitCode, r.stdout.toString() + r.stderr.toString()).toBe(0);
  }

  const values = (mode: Mode, letter: string) => run(mode, ROWS[letter].map(([args, expected]) =>
    `(assert (= ${call("case-" + letter, args)} ${expected}))`));
  const compare = (letter: string) => { for (const mode of MODES) values(mode, letter); };

  test("a: literal fuel calls a tree-building twin with two recursive calls", () => {
    twin("$tree_grow", 2);
    expect(caller("on", "a")).toContain("($tree_grow$st 4 ");
    expect(caller("off", "a")).toContain("($tree_grow 4 ");
    compare("a");
  });

  test("b: computed fuel still calls the original tree builder", () => {
    for (const mode of MODES) {
      frameLoop(mode, "$tree_grow");
      expect(caller(mode, "b")).toContain("($tree_grow _fuel_0 ");
      expect(calls(caller(mode, "b"), "$tree_grow$st")).toBe(0);
    }
    compare("b");
  });

  test("c: 256 calls the twin but 257 calls the frame loop", () => {
    twin("$edge_go", 1);
    expect(caller("on", "c")).toContain("($edge_go$st 256 ");
    expect(caller("off", "c")).toContain("($edge_go 256 ");
    for (const mode of MODES) expect(caller(mode, "c")).toContain("($edge_go 257 ");
    compare("c");
  });

  test("d: a recursive call with a different predecessor disqualifies the def", () => {
    for (const mode of MODES) {
      noTwin(mode, "$stride_go");
      frameLoop(mode, "$stride_go");
      expect(caller(mode, "d")).toContain("($stride_go 3 ");
    }
    compare("d");
  });

  test("e: a tail-only def has a plain loop and no twin", () => {
    for (const mode of MODES) {
      noTwin(mode, "$tail_go");
      const loop = body(mode, "$tail_go");
      expect(loop).toContain("(cl:prog ()");
      expect(loop).toContain("(cl:go :loop)");
      expect(loop).not.toContain("$k");
      expect(caller(mode, "e")).toContain("($tail_go 5 ");
    }
    compare("e");
  });

  test("f: the literal for the second Nat parameter, not the first, selects the twin", () => {
    twin("$second_go", 2);
    expect(caller("on", "f")).toContain("($second_go$st _n_0 4 ");
    expect(caller("off", "f")).toContain("($second_go _n_0 4 ");
    compare("f");
  });

  test("g: the products-pass entry point calls a twin returning both values", () => {
    expect(twin("$pair_go$mv", 1)).toContain("(multiple-value-bind ");
    expect(caller("on", "g$mv")).toContain("($pair_go$mv$st 5 ");
    expect(caller("off", "g$mv")).toContain("($pair_go$mv 5 ");
    for (const mode of MODES) {
      noTwin(mode, "$pair_go");
      expect(caller(mode, "g")).toContain("($pair_go 5 ");
      run(mode, PAIRS.flatMap(([x, lo, hi]) => [
        `(assert (equal (multiple-value-list (bend.bounded::$case_g$mv ${x})) '(${lo} ${hi})))`,
        `(let ((p ${call("case-g", [x])})) (assert (= (bend.bounded::tuple-fst p) ${lo})) (assert (= (bend.bounded::tuple-snd p) ${hi})))`,
      ]));
    }
  });

  test("h: two non-tail calls encounter limits in the order written, with either pass setting", () => {
    twin("$order_go", 4);
    expect(caller("on", "h")).toContain("($order_go$st 1 ");
    expect(caller("off", "h")).toContain("($order_go 1 ");
    const k = 2 ** 24; // k fits, but k*k is one past the largest immediate Nat.
    for (const mode of MODES) {
      values(mode, "h");
      run(mode, [
        signals(call("case-h", [k, 40, false]), CAP),
        signals(call("case-h", [k, 40, true]), ALLOC),
        // Each child also signals when the other is within its limits.
        signals(call("case-h", [k, 2, true]), CAP),
        signals(call("case-h", [3, 40, false]), ALLOC),
      ]);
    }
  });

  test("i: the twin turns a self jump into a call and runs 256 deep on SBCL's default stack", () => {
    const code = twin("$deep_go", 2);
    expect(code).not.toContain("cl:go");
    expect(caller("on", "i")).toContain("($deep_go$st 256 ");
    expect(caller("off", "i")).toContain("($deep_go 256 ");
    compare("i");
  });

  test("j: closure re-entry uses heap frames and runs at depth 500 on SBCL's default stack", () => {
    for (const mode of MODES) {
      noTwin(mode, "$reenter_a");
      frameLoop(mode, "$reenter_a");
      expect(body(mode, "$reenter_b")).toContain("($reenter_a 256 ");
    }
    compare("j");
  });

  test("k: only the inner loop gets a twin when the outer loop names its fuel", () => {
    twin("$nested_inner", 1);
    for (const mode of MODES) {
      noTwin(mode, "$nested_outer");
      frameLoop(mode, "$nested_outer");
      expect(caller(mode, "k")).toContain("($nested_outer 3 ");
    }
    expect(body("on", "$nested_outer")).toContain("($nested_inner$st 4 ");
    expect(body("off", "$nested_outer")).toContain("($nested_inner 4 ");
    compare("k");
  });

  test("l: a call naming fuel two helpers away still rules out a twin", () => {
    for (const mode of MODES) {
      noTwin(mode, "$nested_indirect");
      expect(caller(mode, "l")).toContain("($nested_indirect 2 ");
      expect(body(mode, "$nested_indirect")).toContain("($nested_first ");
      expect(body(mode, "$nested_first")).toContain("($nested_second ");
    }
    expect(body("on", "$nested_second")).toContain("($nested_inner$st 5 ");
    expect(body("off", "$nested_second")).toContain("($nested_inner 5 ");
    compare("l");
  });

  test("m: the sums entry point calls an emitted bounded twin with tag and fields", () => {
    twin("$sum_fuel_helper$tp1", 1);
    expect(body("on", "$sum_fuel_run$tp1")).toContain("($sum_fuel_helper$tp1$st 4 _s_tag_0 _s_0_0 _s_1_0)");
    expect(body("off", "$sum_fuel_run$tp1")).toContain("($sum_fuel_helper$tp1 4 ");
    compare("m");
  });

  test("n: a self-call inside a lambda rules out a twin", () => {
    for (const mode of MODES) {
      noTwin(mode, "$lambda_go");
      expect(caller(mode, "n")).toContain("($lambda_go 3 ");
      expect(body(mode, "$lambda_go")).toMatch(/\(lambda \([^)]*\) \(\$lambda_go /);
    }
    compare("n");
  });

  test("o: an unsafe sibling re-entering a fuel def uses heap frames", () => {
    for (const mode of MODES) {
      noTwin(mode, "$mutual_a");
      frameLoop(mode, "$mutual_a");
      expect(body(mode, "$mutual_b")).toContain("($mutual_a 256 ");
    }
    compare("o");
  });

  test("main mixes every case and gives Bend's result with the pass on and off", () => {
    for (const mode of MODES) run(mode, [`(assert (= ${call("main", [])} ${MAIN}))`]);
  });

  test("--report frames: only eligible literal calls count toward the bounded specialization", () => {
    const stack = "applied, 1 call that names its depth: a twin that calls itself on the machine stack";
    const lines = (mode: Mode, def: string) => variants[mode].report.split("\n").filter((l) => l.startsWith("frames " + def + " "));
    for (const [name, symbol] of [["tree.grow", "$tree_grow"], ["edge.go", "$edge_go"]]) {
      const report = `frames ${name} [${symbol}]: ${stack}`;
      expect(lines("on", name).filter((l) => l.includes("machine stack"))).toEqual([report]);
      expect(lines("off", name)).toEqual(lines("on", name).filter((l) => l !== report));
    }
    const declined = ["frames stride.go [$stride_go]: applied, calls of itself: 2 on the heap, 0 on the stack"];
    expect(lines("on", "stride.go")).toEqual(declined);
    expect(lines("off", "stride.go")).toEqual(declined);
  });
});

// Use value IR where the distinction at the pass boundary matters: Bend's 257n arrives as a
// conversion, and a scrutinized variable in the Bend fixture can arrive as a reconstruction.
const natLit = (value: number): Node => ({ $: "Lit", value, ty: NAT });
const natCall = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: NAT });
function counter(wrongFuel = false, u = unitNew(), id = "counter") {
  const fuel = fresh(u, "fuel", NAT), other = fresh(u, "other", NAT), pred = fresh(u, "pred", NAT);
  const d: BoundedDef = {
    id, params: [fuel, other], ret: NAT, loop: [id],
    body: { $: "Match", num: "Nat", on: ref(fuel), ty: NAT, arms: [
      { pat: { k: "lit", value: 0 }, body: ref(other) },
      { pat: { k: "lit", value: 1, fields: [pred] },
        body: { $: "Prim", op: "nat_add", ty: NAT, args: [natCall(id, ref(wrongFuel ? other : pred), ref(other)), natLit(1)] } },
    ] },
  };
  return { u, d, other, pred };
}

const literalCaller = (id: string, target: string, fuel: number): BoundedDef =>
  ({ id, params: [], ret: NAT, loop: [], body: natCall(target, natLit(fuel), natLit(0)) });

test("bounded IR: 257 as a Nat Lit is rejected even though 256 is accepted", () => {
  const { u, d } = counter();
  const { twins, bodies } = bounded(u, [d, literalCaller("within", d.id, 256), literalCaller("outside", d.id, 257)]);
  expect(twins.map(({ id, calls }) => [id, calls])).toEqual([["counter$st", 1]]);
  expect(bodies.get("within")).toEqual(natCall("counter$st", natLit(256), natLit(0)));
  expect([...bodies.keys()]).toEqual(["within"]);
});

test("bounded IR: another Nat variable is not the predecessor", () => {
  expect(fuelOf(counter(true).d)).toBe(-1);
});


test("bounded IR: a body fits at the width limit, but not one node past it", () => {
  const { u, d } = counter();
  const defs = [d, literalCaller("caller", d.id, 4)];
  // The match and its scrutinee, the base result, and five nodes in the recursive arm.
  const within = bounded(u, defs, 256, 8);
  expect(within.twins.map(({ id }) => id)).toEqual(["counter$st"]);
  const outside = bounded(u, defs, 256, 7);
  expect(outside.twins).toEqual([]);
  expect(outside.bodies.size).toBe(0);
  expect(outside.dropped).toEqual([d.id]);
});

test("bounded IR: a helper calling back with computed fuel still rules out a twin", () => {
  const { u, d, other } = counter();
  const m = d.body;
  if (m.$ !== "Match") throw new Error("expected a Nat match");
  m.arms[0] = { ...m.arms[0]!, body: natCall("helper", ref(other)) };
  const n = fresh(u, "n", NAT);
  const helper: BoundedDef = { id: "helper", params: [n], ret: NAT, loop: [], body: natCall(d.id, ref(n), natLit(0)) };
  expect(fuelOf(d)).toBe(0);
  const { twins, bodies, dropped } = bounded(u, [d, helper, literalCaller("caller", d.id, 4)]);
  expect(twins).toEqual([]);
  expect(bodies.size).toBe(0);
  expect(dropped).toEqual([d.id]);
});

test("bounded IR: reachable Apply or a named fuel rules out a twin, but an over-limit literal does not", () => {
  const { u, d, other } = counter();
  const { d: inner } = counter(false, u, "inner");
  const m = d.body;
  if (m.$ !== "Match") throw new Error("expected a Nat match");
  m.arms[0] = { ...m.arms[0]!, body: natCall("helper", ref(other)) };
  const n = fresh(u, "n", NAT);
  const fn: Ty = { k: "fn", params: [], ret: NAT };
  const lam: Node = { $: "Lam", params: [], body: ref(n), ty: fn };
  const through = (body: Node) => {
    const helper: BoundedDef = { id: "helper", params: [n], ret: NAT, loop: [], body };
    return bounded(u, [d, helper, inner, literalCaller("caller", d.id, 4)]);
  };
  const applied = through({ $: "Apply", f: lam, args: [], ty: NAT });
  expect(applied.twins).toEqual([]);
  expect(applied.dropped).toEqual([d.id]);
  const named = through(natCall(inner.id, natLit(256), ref(n)));
  expect(named.twins.map(({ id }) => id)).toEqual(["inner$st"]);
  expect(named.dropped).toEqual([d.id]);
  const over = through(natCall(inner.id, natLit(257), ref(n)));
  expect(over.twins.map(({ id }) => id)).toEqual(["counter$st"]);
  expect(over.dropped).toEqual([]);
});

test("bounded IR: even passing the matched predecessor inside a lambda disqualifies fuel", () => {
  const { u, d, other, pred } = counter();
  const m = d.body;
  if (m.$ !== "Match") throw new Error("expected a Nat match");
  const arm = m.arms[1]!;
  const n = fresh(u, "n", NAT);
  const fn: Ty = { k: "fn", params: [NAT], ret: NAT };
  const lam: Node = { $: "Lam", params: [n], body: natCall(d.id, ref(pred), ref(n)), ty: fn };
  m.arms[1] = { ...arm, body: { $: "Prim", op: "nat_add", args: [arm.body, { $: "Apply", f: lam, args: [ref(other)], ty: NAT }], ty: NAT } };
  expect(fuelOf(d)).toBe(-1);
});

test("bounded IR: a jump to another def of a loop is followed as a call is", () => {
  const { u, d, other } = counter();
  const m = d.body;
  if (m.$ !== "Match") throw new Error("expected a Nat match");
  m.arms[0] = { ...m.arms[0]!, body: natCall("ping", ref(other)) };
  const n = fresh(u, "n", NAT), k = fresh(u, "k", NAT);
  // ping jumps to pong, and only pong calls the fuel def again
  const ping: BoundedDef = { id: "ping", params: [n], ret: NAT, loop: ["ping", "pong"], body: { $: "Jump", to: 1, args: [ref(n)], ty: NAT } };
  const pong: BoundedDef = { id: "pong", params: [k], ret: NAT, loop: ["ping", "pong"], body: natCall(d.id, ref(k), natLit(0)) };
  const { twins, bodies, dropped } = bounded(u, [d, ping, pong, literalCaller("caller", d.id, 4)]);
  expect(twins).toEqual([]);
  expect(bodies.size).toBe(0);
  expect(dropped).toEqual([d.id]);
});
