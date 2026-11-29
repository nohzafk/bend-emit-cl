import { expect, test } from "bun:test";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Node, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { decide, size } from "../src/pass/inline.ts";
import type { InlineIn, Limits } from "../src/pass/inline.ts";

const u = unitNew();
const v = (hint: string): Var => fresh(u, hint, U32);
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const call = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: U32 });
const [p, q] = [v("p"), v("q")];
// a body of weight n: n operations in a row
const ops = (n: number): Node => (n === 0 ? ref(p) : prim("add", ops(n - 1), lit(1)));
const def = (id: string, body: Node, rest: Partial<InlineIn> = {}): InlineIn => ({ id, body, loop: [], refs: 2, forward: false, ...rest });
const limits: Limits = { size: 4, exp: 8, caller: 20, huge: 30, round: 10, states: 3 };

test("size: operations, calls and arms weigh; variables, constants, bindings and names do not", () => {
  expect(size(ref(p))).toBe(0);
  expect(size(lit(3))).toBe(0);
  expect(size(prim("add", ref(p), lit(1)))).toBe(1);
  expect(size({ $: "Make", ctor: "Pair", args: [ref(p), ref(q)], ty: U32 })).toBe(1);
  expect(size(call("f", prim("add", ref(p), lit(1))))).toBe(3);
  expect(size({ $: "Let", v: q, val: prim("add", ref(p), lit(1)), body: ref(q), ty: U32 })).toBe(1);
  expect(size({ $: "Lam", params: [q], body: prim("add", ref(q), lit(1)), ty: U32 })).toBe(2);
  // Both arms are bare: the match weighs one, plus one for h. The unread tail costs nothing.
  const [h, tl] = [v("h"), v("tl")];
  const match: Extract<Node, { $: "Match" }> = {
    $: "Match",
    on: ref(p),
    arms: [
      { pat: { k: "ctor", ctor: "Nil", fields: [] }, body: lit(0) },
      { pat: { k: "ctor", ctor: "Cons", fields: [h, tl] }, body: ref(h) },
    ],
    ty: U32,
  };
  expect(size(match)).toBe(2);
  // Two non-bare arms, two operations, one read field.
  expect(
    size({
      ...match,
      arms: [
        { ...match.arms[0]!, body: prim("add", ref(p), lit(1)) },
        { ...match.arms[1]!, body: prim("add", ref(h), lit(1)) },
      ],
    }),
  ).toBe(5);
  const row = (value: number): { pat: { k: "lit"; value: number }; body: Node } => ({ pat: { k: "lit", value }, body: lit(value * 7) });
  expect(size({ $: "Match", on: ref(p), arms: [row(0), row(1), row(2), row(3)], ty: U32 })).toBe(1);
});

test("decide: a small body is inline; one over the limit, a loop's def and a def referred to from before it are not", () => {
  const r = decide([def("small", ops(4)), def("big", ops(5)), def("loop", ops(1), { loop: ["loop"] }), def("fwd", ops(1), { forward: true })], false, limits);
  expect([...r.inline]).toEqual(["small"]);
  expect(r.size.get("big")).toBe(5);
});

test("decide: the inline defs a body calls count with it, once for each call", () => {
  // leaf weighs 3; one call of it: 2 + 3; two calls and an operation: 1 + 2 * (2 + 3) = 11 > 8
  const r = decide([def("leaf", ops(3)), def("one", call("leaf", ref(p))), def("two", prim("add", call("leaf", ref(p)), call("leaf", ref(q)))), def("far", call("big", ref(p))), def("big", ops(9))], false, limits);
  expect(r.exp.get("one")).toBe(5);
  expect(r.inline.has("one")).toBe(true);
  expect(r.size.get("two")).toBe(5);
  expect(r.exp.get("two")).toBe(11);
  expect(r.inline.has("two")).toBe(false);
  // a callee that is not inline adds nothing
  expect(r.exp.get("far")).toBe(2);
});

test("decide: a loop's expansion is the whole loop's", () => {
  const r = decide([def("leaf", ops(3)), def("a", call("leaf", ref(p)), { loop: ["a", "b"] }), def("b", ops(2), { loop: ["a", "b"] })], false, limits);
  expect(r.exp.get("a")).toBe(2 + 3 + 2);
  expect(r.exp.get("b")).toBe(2 + 3 + 2);
});

test("decide: in a unit of very many defs a def referred to once is held back, unless its caller is inline in several places", () => {
  const defs = [
    def("node", ops(1), { refs: 1, caller: "table" }),
    def("table", call("node", ref(p)), { refs: 1, caller: "top" }),
    def("helper", ops(1), { refs: 1, caller: "wrap" }),
    def("inner", ops(1), { refs: 1, caller: "helper" }),
    def("wrap", call("helper", ref(p)), { refs: 3 }),
    def("top", call("table", ref(p)), { refs: 0 }),
  ];
  const many = decide(defs, true, limits);
  // wrap is inline and referred to three times: helper is expanded in three places, so it is not held back
  expect(many.single.has("helper")).toBe(false);
  expect(many.inline.has("helper")).toBe(true);
  // a table's node under a table that is itself referred to once stays out of line, and so does what only it calls
  expect(many.single.has("node")).toBe(true);
  expect(many.single.has("table")).toBe(true);
  expect(many.inline.has("node")).toBe(false);
  // inner's caller is helper, which is expanded in several places with its own caller: so is inner
  expect(many.single.has("inner")).toBe(false);
  // a unit of few defs holds nothing back
  const few = decide(defs, false, limits);
  expect(few.single.size).toBe(0);
  expect(few.inline.has("node")).toBe(true);
});

const jump = (...args: Node[]): Node => ({ $: "Jump", to: 0, args, ty: U32 });
const match = (zero: Node, other: Node): Node => ({
  $: "Match",
  on: ref(p),
  ty: U32,
  arms: [
    { pat: { k: "lit", value: 0 }, body: zero },
    { pat: { k: "default" }, body: other },
  ],
});
const loop = (body: Node, rest: Partial<InlineIn> = {}): InlineIn => def("loop", body, { loop: ["loop"], ...rest });
const heavy = def("heavy", ops(5));

function expectRounds(result: ReturnType<typeof decide>, takes: [string, string[]][], kept: string[]): void {
  expect(new Map([...result.takes].map(([id, names]) => [id, [...names].sort()]))).toEqual(new Map(takes));
  expect([...result.kept].sort()).toEqual([...kept].sort());
}

test("round inline: a heavy def called on every jumping path is kept", () => {
  const r = decide([heavy, loop(match(jump(call("heavy")), jump(call("heavy"))))], false, limits);
  expect(r.inline.has("heavy")).toBe(false);
  expectRounds(r, [["loop", ["heavy"]]], ["heavy"]);
});

test("round inline: calling on only one jumping Match arm does not count", () => {
  expectRounds(decide([heavy, loop(match(jump(call("heavy")), jump(ref(p))))], false, limits), [], []);
});

test("round inline: calling only on a returning Match arm does not count", () => {
  expectRounds(decide([heavy, loop(match(call("heavy"), jump(ref(p))))], false, limits), [], []);
});

const stateMatch = (...bodies: Node[]): Extract<Node, { $: "Match" }> => ({
  $: "Match",
  on: ref(p),
  num: "U32",
  ty: U32,
  arms: bodies.map((body, i) => ({ pat: i === bodies.length - 1 ? { k: "default" } : { k: "lit", value: i }, body })),
});
const states = [def("a", ops(5)), def("b", ops(5)), def("c", ops(5))];
const stateJumps = states.map(({ id }) => jump(call(id)));
// Each arm costs 1 + jump 2 + call 2 before adding the helper's weight of 5.
const stateLimits: Limits = { ...limits, caller: 30 };

test("round inline: a three-arm U32 state match names each jumping arm's helper", () => {
  const r = decide([...states, loop(stateMatch(...stateJumps))], false, stateLimits);
  expectRounds(r, [["loop", ["a", "b", "c"]]], ["a", "b", "c"]);
  expect(r.full.get("loop")).toBe(30);
});

test("round inline: a two-arm U32 state match still intersects the arms", () => {
  expectRounds(decide([...states, loop(stateMatch(...stateJumps.slice(0, 2)))], false, stateLimits), [], []);
});

test("round inline: a three-arm constructor state match still intersects the arms", () => {
  const state = fresh(u, "state", { k: "adt", id: "State", args: [] });
  const body: Node = {
    $: "Match",
    on: ref(state),
    ty: U32,
    arms: ["A", "B", "C"].map((ctor, i) => ({ pat: { k: "ctor", ctor, fields: [] }, body: stateJumps[i]! })),
  };
  expectRounds(decide([...states, loop(body)], false, stateLimits), [], []);
});

test("round inline: a returning U32 state arm does not contribute its helper", () => {
  const body = stateMatch(...stateJumps.slice(0, 2), call("c"));
  expectRounds(decide([...states, loop(body)], false, stateLimits), [["loop", ["a", "b"]]], ["a", "b"]);
});

test("round inline: a U32 state arm's helper over the round limit is not named", () => {
  const r = decide([...states.slice(0, 2), def("c", ops(limits.round + 1)), loop(stateMatch(...stateJumps))], false, stateLimits);
  expectRounds(r, [["loop", ["a", "b"]]], ["a", "b"]);
});

test("round inline: a U32 state match over the caller limit names no helpers", () => {
  const r = decide([...states, loop(stateMatch(...stateJumps))], false, { ...stateLimits, caller: stateLimits.caller - 1 });
  expect(r.exp.get("loop")).toBe(15);
  expectRounds(r, [], []);
  expect(r.full.has("loop")).toBe(false);
});

test("round inline: over the caller limit a U32 state match names what every state calls", () => {
  const common = def("d", ops(5));
  const arm = (id: string): Node => jump({ $: "Call", def: id, args: [call("d")], ty: U32 });
  const defs = [common, ...states, loop(stateMatch(arm("a"), arm("b"), arm("c")))];
  const all = decide(defs, false, { ...limits, caller: 1000 });
  expectRounds(all, [["loop", ["a", "b", "c", "d"]]], ["a", "b", "c", "d"]);
  const r = decide(defs, false, { ...limits, caller: all.full.get("loop")! - 1 });
  expectRounds(r, [["loop", ["d"]]], ["d"]);
  expect(r.full.get("loop")!).toBeLessThan(all.full.get("loop")!);
});

test("round inline: follow an inline def to the heavy def it always calls", () => {
  const r = decide([heavy, def("small", call("heavy")), loop(jump(call("small")))], false, limits);
  expect(r.inline.has("small")).toBe(true);
  expectRounds(r, [["loop", ["heavy"]]], ["heavy"]);
});

test("round inline: an inline def calling on only one Match arm does not count", () => {
  const r = decide([heavy, def("small", match(call("heavy"), ref(p))), loop(jump(call("small")))], false, limits);
  expect(r.inline.has("small")).toBe(true);
  expectRounds(r, [], []);
});

test("round inline: a call inside a lambda body does not count", () => {
  const lam: Node = { $: "Lam", params: [], body: call("heavy"), ty: U32 };
  expectRounds(decide([heavy, loop(jump(lam))], false, limits), [], []);
});

test("round inline: a def given after the loop is not available to expand", () => {
  expectRounds(decide([loop(jump(call("heavy"))), { ...heavy, forward: true }], false, limits), [], []);
});

test("round inline: the round limit uses expansion weight, not body weight", () => {
  const large = def("large", prim("add", ops(4), call("small")));
  const r = decide([def("small", ops(4)), large, loop(jump(call("large")))], false, limits);
  expect(r.size.get("large")).toBe(7);
  expect(r.exp.get("large")).toBe(11);
  expectRounds(r, [], []);
});

test("round inline: only the kept loop itself is named by the outer loop", () => {
  const inner = def("inner", jump(prim("add", ops(5), call("heavy"))), { loop: ["inner"] });
  const r = decide([heavy, inner, loop(jump(call("inner")))], false, limits);
  expectRounds(
    r,
    [
      ["inner", ["heavy"]],
      ["loop", ["inner"]],
    ],
    ["heavy", "inner"],
  );
});

test("round inline: a named loop contributes its own full weight", () => {
  const inner = def("inner", jump(prim("add", ops(5), call("heavy"))), { loop: ["inner"] });
  const r = decide([heavy, inner, loop(jump(call("inner")))], false, limits);
  // Inner: jump 2 + add 1 + ops 5 + call 2 + heavy 5. Outer: jump 2 + call 2 + inner 15.
  expect(r.full.get("inner")).toBe(15);
  expect(r.full.get("loop")).toBe(19);
});

test("round inline: what the outer loop names counts inside a named loop too", () => {
  // inner calls heavy only where it returns, so it names tick alone; expanded in the outer loop, which names
  // heavy, that call of heavy is expanded as well
  const tick = def("tick", ops(5));
  const inner = def("inner", match(call("heavy"), jump(call("tick"))), { loop: ["inner"] });
  const run = (caller: number) => decide([heavy, tick, inner, loop(jump(call("heavy"), call("inner")))], false, { ...limits, caller });
  const under = run(29);
  expectRounds(
    under,
    [
      ["inner", ["tick"]],
      ["loop", ["heavy", "inner"]],
    ],
    ["heavy", "inner", "tick"],
  );
  // Inner alone: match 2 + call 2 + jump 2 + call 2 + tick 5.
  expect(under.full.get("inner")).toBe(13);
  // Outer: jump 2 + call 2 + heavy 5 + call 2 + inner (8 + heavy 5 + tick 5).
  expect(under.full.get("loop")).toBe(29);
  const over = run(28);
  expectRounds(over, [["inner", ["tick"]]], ["tick"]);
  expect(over.full.has("loop")).toBe(false);
});

test("round inline: full counts each named call and drops names over the caller limit", () => {
  const small = def("small", ops(1));
  const run = (n: number) => decide([heavy, small, loop(jump(call("small"), ...Array.from({ length: n }, () => call("heavy"))))], false, limits);
  const under = run(2);
  expectRounds(under, [["loop", ["heavy"]]], ["heavy"]);
  // Jump 2 + inline call (2 + 1) + two named calls (2 + 5 each) = 19.
  expect(under.full.get("loop")).toBe(19);
  const over = run(3);
  expectRounds(over, [], []);
  expect(over.full.has("loop")).toBe(false);
});

test("round inline: a later non-inline def cannot lead to an earlier candidate", () => {
  const forward = def("forward", prim("add", ops(2), call("heavy")), { forward: true });
  const r = decide([heavy, loop(jump(call("forward"))), forward], false, limits);
  expect(r.inline.has("forward")).toBe(false);
  expectRounds(r, [], []);
});

test("round inline: loops name the same shared helper in either order", () => {
  const small = def("small", call("heavy"));
  const a = loop(jump(call("small")));
  const b = def("other", jump(call("heavy")), { loop: ["other"] });
  const ab = decide([heavy, small, a, b], false, limits);
  const ba = decide([heavy, small, b, a], false, limits);
  expect(ab.takes).toEqual(ba.takes);
  expectRounds(
    ab,
    [
      ["loop", ["heavy"]],
      ["other", ["heavy"]],
    ],
    ["heavy"],
  );
});

test("round inline: a size-inline def called in every round is not kept", () => {
  const r = decide([def("small", ops(4)), loop(jump(call("small")))], false, limits);
  expect(r.inline.has("small")).toBe(true);
  expectRounds(r, [], []);
});

const pick = { pick: (n: Node) => n.$ === "Prim" && n.op === "if" };

test.each(["and", "or"])("round inline: only the first operand of %s is surely evaluated", (op) => {
  const other = def("other", ops(5));
  const r = decide([heavy, other, loop(jump(prim(op, call("heavy"), call("other"))))], false, limits, {
    ...pick,
    first: (n) => n.$ === "Prim" && n.op === op,
  });
  expectRounds(r, [["loop", ["heavy"]]], ["heavy"]);
});

test.each([
  ["the selector", call("heavy"), ref(p), ref(q), true],
  ["one arm", ref(p), call("heavy"), ref(q), false],
  ["both arms", ref(p), call("heavy"), call("heavy"), true],
] as const)("round inline: calls in %s of a pick", (_where, selector, yes, no, counts) => {
  const takes: [string, string[]][] = counts ? [["loop", ["heavy"]]] : [];
  const kept = counts ? ["heavy"] : [];
  const fromJump = loop(jump(prim("if", selector, yes, no)));
  const toJump = loop(prim("if", selector, jump(yes), jump(no)));
  expectRounds(decide([heavy, fromJump], false, limits, pick), takes, kept);
  expectRounds(decide([heavy, toJump], false, limits, pick), takes, kept);
});

test("round inline: mutually recursive defs are not kept and only own loops take", () => {
  const a = def("a", jump(call("heavy")), { loop: ["a", "b"] });
  const b = def("b", jump(call("heavy")), { loop: ["a", "b"] });
  const plain = def("plain", call("heavy"));
  const r = decide([heavy, a, b, plain, loop(jump(call("a"), call("b")))], false, limits);
  expectRounds(r, [], []);
});

test("round inline: candidates no loop names are not kept", () => {
  const unused = def("unused", ops(5));
  const r = decide([heavy, unused, loop(jump(call("heavy")))], false, limits);
  expectRounds(r, [["loop", ["heavy"]]], ["heavy"]);
});
