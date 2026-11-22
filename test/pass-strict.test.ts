import { expect, test } from "bun:test";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Arm, Node, Var } from "../src/ir/node.ts";
import { U32 } from "../src/ir/types.ts";
import { CHEAP_MAX, always, argKind, bodyLowered, cheap, roundVars, settle, stepsSeen } from "../src/pass/strict.ts";
import { STRICT_OPS } from "../src/pass/strict-ops.ts";
import type { Budget, DefIn, StrictCx, StrictOps } from "../src/pass/strict.ts";

// The operations of these tests: and, or, if, delay as their names say; div reads its second argument first and
// may not read its first; slow is not cheap; every other operation reads all its arguments and takes one step.
// A value is tested for SCon, and an SCon's fields are read, at a cost.
const ops: StrictOps = {
  bare: (n) => n.$ === "Var" || n.$ === "Lit",
  shape: (n) => (n.op === "and" || n.op === "or" ? "and" : n.op === "if" ? "pick" : n.op === "delay" ? "delay" : null),
  reads: (n, i) => !(n.$ === "Prim" && n.op === "div" && i === 0),
  steps: (n) => (n.$ === "Prim" && n.op === "slow" ? "it is slow" : 1),
  test: (c) => c !== "SCon",
  field: (c) => c !== "SCon",
};
const u = unitNew();
const v = (hint: string): Var => fresh(u, hint, U32);
const lit = (value: number): Node => ({ $: "Lit", value, ty: U32 });
const prim = (op: string, ...args: Node[]): Node => ({ $: "Prim", op, args, ty: U32 });
const call = (def: string, ...args: Node[]): Node => ({ $: "Call", def, args, ty: U32 });
const jump = (to: number, ...args: Node[]): Node => ({ $: "Jump", to, args, ty: U32 });
const lam = (body: Node): Node => ({ $: "Lam", params: [v("x")], body, ty: U32 });
const match = (p: Var, arms: Arm[], num?: string): Node => ({ $: "Match", on: ref(p), arms, ty: U32, ...(num ? { num } : {}) });
const ctor = (c: string, fields: Var[], body: Node): Arm => ({ pat: { k: "ctor", ctor: c, fields }, body });
const row = (value: number, body: Node, fields: Var[] = [], bits = 32): Arm => ({ pat: { k: "lit", value, bits, fields }, body });

interface World {
  lazy?: Record<string, boolean[]>;
  thunk?: Var[];
  steps?: Record<string, number>;
  self?: StrictCx["self"];
}
const cxOf = (w: World = {}): StrictCx => ({ ops, lazy: (d) => w.lazy?.[d] ?? [], thunk: (x) => (w.thunk ?? []).includes(x), steps: (d) => w.steps?.[d], ...(w.self ? { self: w.self } : {}) });
const [p, q, c] = [v("p"), v("q"), v("c")];

test("always: a variable, a call's arguments for the parameters that are not lazy", () => {
  const cx = cxOf({ lazy: { g: [false, true] } });
  expect(always(ref(p), p, cx)).toBe(true);
  expect(always(ref(q), p, cx)).toBe(false);
  expect(always(lit(1), p, cx)).toBe(false);
  expect(always(call("g", ref(p), lit(0)), p, cx)).toBe(true);
  expect(always(call("g", lit(0), ref(p)), p, cx)).toBe(false);
  // not a thunk for a lazy parameter either: what is cheap does not decide what is read
  expect(always(call("g", lit(0), prim("add", ref(p), lit(1))), p, cx)).toBe(false);
  expect(always({ $: "Make", ctor: "Pair", args: [lit(0), ref(p)], ty: U32 }, p, cx)).toBe(true);
  expect(always({ $: "Apply", f: ref(q), args: [ref(p)], ty: U32 }, p, cx)).toBe(true);
});

test("always: and, or read their first argument; if its test, or both arms; a function value and a delay nothing", () => {
  const cx = cxOf();
  expect(always(prim("and", ref(p), ref(q)), p, cx)).toBe(true);
  expect(always(prim("or", ref(q), ref(p)), p, cx)).toBe(false);
  expect(always(prim("if", ref(p), lit(0), lit(1)), p, cx)).toBe(true);
  expect(always(prim("if", ref(c), ref(p), lit(1)), p, cx)).toBe(false);
  expect(always(prim("if", ref(c), ref(p), prim("add", ref(p), lit(1))), p, cx)).toBe(true);
  expect(always(lam(ref(p)), p, cx)).toBe(false);
  expect(always(prim("delay", ref(p)), p, cx)).toBe(false);
});

test("always: a match reads what it is on, also with one arm that reads no field; else every arm must read", () => {
  const cx = cxOf();
  const [h, t, x] = [v("h"), v("t"), v("x")];
  expect(always(match(p, [ctor("Unit", [], lit(0))]), p, cx)).toBe(true);
  expect(always(match(c, [ctor("Nil", [], ref(p)), ctor("Cons", [h, t], prim("add", ref(p), lit(1)))]), p, cx)).toBe(true);
  expect(always(match(c, [ctor("Nil", [], lit(0)), ctor("Cons", [h, t], ref(p))]), p, cx)).toBe(false);
  // A pattern binding is not a read; reading a field does not read unrelated p.
  expect(always(match(c, [ctor("Cons", [h, t], lit(0))]), h, cx)).toBe(false);
  expect(always(match(c, [ctor("Cons", [h, t], ref(h))]), p, cx)).toBe(false);
  expect(always({ $: "Let", v: x, val: ref(p), body: lit(0), ty: U32 }, p, cx)).toBe(true);
  expect(always({ $: "Let", v: x, val: lit(0), body: ref(p), ty: U32 }, p, cx)).toBe(true);
});

test("always: an operation reads an argument it binds first, and a variable only where its form always does", () => {
  const cx = cxOf();
  expect(always(prim("div", ref(p), ref(q)), q, cx)).toBe(true);
  expect(always(prim("div", ref(p), ref(q)), p, cx)).toBe(false);
  expect(always(prim("div", prim("add", ref(p), lit(1)), ref(q)), p, cx)).toBe(true);
});

test("argKind: at a Jump to the def's own arm, an argument that reads the lazy parameter it is for is computed in that round; always counts no read there", () => {
  const [n, acc] = [v("n"), v("acc")];
  const self = { def: "go", loop: ["go", "other"], params: [n, acc] };
  const next = prim("add", ref(acc), lit(1));
  const may = cxOf({ lazy: { go: [false, true], other: [false, true] }, thunk: [acc], self });
  expect(argKind(next, may, { made: [acc], parts: [] })).toBe("round");
  // computed in the round by the emitter: the source reads neither acc nor what else the argument reads there
  expect(always(jump(0, ref(n), next), acc, may)).toBe(false);
  expect(always(jump(0, ref(n), prim("add", ref(acc), ref(p))), p, may)).toBe(false);
  // an argument for a parameter that is not lazy is read
  expect(always(jump(0, prim("add", ref(n), ref(p)), ref(acc)), p, may)).toBe(true);
  // the variable itself is passed on; an argument that does not read it is cheap or a thunk; another def's arm is no round
  expect(argKind(ref(acc), may, { made: [acc], parts: [] })).toBe("pass");
  expect(always(jump(0, ref(n), ref(acc)), acc, may)).toBe(false);
  expect(argKind(prim("add", ref(n), lit(1)), may, { made: [acc], parts: [] })).toBe("now");
  expect(always(jump(1, ref(n), next), acc, may)).toBe(false);
  // a lazy parameter that never holds a thunk is a value: nothing to wrap
  const value = cxOf({ lazy: { go: [false, true] }, self });
  expect(argKind(next, value, { made: [acc], parts: [] })).toBe("now");
  expect(always(jump(0, ref(n), next), acc, value)).toBe(false);
});

test("roundVars: the parameters whose value the rounds make from a parameter's; an argument that names one is computed in the round", () => {
  const [n, a, b, k, d] = [v("n"), v("a"), v("b"), v("k"), v("d")];
  const lazy = [false, true, true, true, true];
  const go = (...args: Node[]) => ({ id: "go", params: [n, a, b, k, d], loop: ["go"], body: match(n, [row(0, ref(a)), row(1, jump(0, ref(n), ...args))]) });
  const world = cxOf({ lazy: { go: lazy, keep: [true] } });
  const names = (d0: ReturnType<typeof go>) => roundVars(d0, lazy).map((r) => r.made.map((x) => x.hint));
  // a from b, b from k as it is, k from a; d from a, and nothing from d
  const ring = go(prim("add", ref(b), lit(1)), ref(k), prim("add", ref(a), lit(1)), prim("add", ref(a), lit(1)));
  // d is made from a, so from b and k too; nothing is made from d but d
  expect(names(ring)).toEqual([[], ["a", "b", "k", "d"], ["b", "a", "k", "d"], ["k", "a", "b", "d"], ["d"]]);
  const [, forA, , , forD] = roundVars(ring, lazy);
  const may = cxOf({ lazy: { go: lazy }, thunk: [a, b, k, d], self: { def: "go", loop: ["go"], params: [n, a, b, k, d] } });
  // a's next value names b, whose value two rounds on is made from a's
  expect(argKind(prim("add", ref(b), lit(1)), may, forA)).toBe("round");
  // d's next value names a, and nothing a is made from comes from d: a thunk on a value some round computed
  expect(argKind(prim("add", ref(a), lit(1)), may, forD)).toBe("thunk");
  // a parameter passed on as it is to a lazy parameter of a call is named there: the call may read it
  const kept = go(call("keep", ref(a)), call("keep", ref(k)), call("keep", ref(b)), ref(d));
  expect(names(kept)).toEqual([[], ["a"], ["b", "k"], ["k", "b"], ["d"]]);
  const mayA = cxOf({ lazy: { go: lazy, keep: [true] }, thunk: [a], steps: {} });
  expect(argKind(call("keep", ref(a)), mayA, roundVars(kept, lazy)[1])).toBe("round");
  // and one that names no such parameter is not
  expect(argKind(call("keep", ref(d)), mayA, roundVars(kept, lazy)[1])).not.toBe("round");
  // a parameter that is not lazy is a value every round: nothing is made from a thunk through it
  const strict = [false, true, false, true, true];
  expect(roundVars(ring, strict).map((r) => r.made.map((x) => x.hint))).toEqual([[], ["a", "k", "d"], [], ["k"], ["d"]]);
  // a call of another def of the loop is no round of this one
  const other = { ...ring, loop: ["other", "go"] };
  expect(roundVars(other, lazy).map((r) => r.made.map((x) => x.hint))).toEqual([[], ["a"], ["b"], ["k"], ["d"]]);
});

test("round fields: a lazy parameter's own fields are computed in the round", () => {
  const [a, first, second, nested] = [v("a"), v("first"), v("second"), v("nested")];
  const next = (field: Var) => call("deep", ref(field));
  const go = { id: "go", params: [a], loop: ["go"], body: match(a, [
    ctor("First", [first], match(first, [ctor("Inner", [nested], jump(0, next(nested)))])),
    ctor("Second", [second], jump(0, next(second))),
  ]) };
  const [acc] = roundVars(go, [true]);
  // A field read counts even when the parameter cannot hold a thunk.
  expect(argKind(next(second), cxOf({ thunk: [] }), acc)).toBe("round");
  // A field read also counts when the parameter may hold a thunk.
  expect(argKind(next(second), cxOf({ thunk: [a] }), acc)).toBe("round");
  // A match on a part binds a part of the original parameter.
  expect(argKind(next(nested), cxOf({ thunk: [] }), acc)).toBe("round");
  // Fields in every arm, including the nested arm, count as parts.
  expect(acc!.parts).toEqual([first, second, nested]);
  // A strict parameter has no round parts even when matched.
  expect(roundVars(go, [false])[0]!.parts).toEqual([]);
  // A def that does not loop has no round parts even for a lazy parameter.
  expect(roundVars({ ...go, loop: [] }, [true])[0]!.parts).toEqual([]);
});

test("round fields: a field of another parameter is a value at hand, on a ring with this one or not", () => {
  const [a, b, field] = [v("a"), v("b"), v("field")];
  const nextA = call("deep", ref(field));
  // a's next value reads a field of b; b's next value names a: a ring by names, a to b
  const go = { id: "go", params: [a, b], loop: ["go"], body: match(b, [ctor("Pair", [field], jump(0, nextA, call("deep", ref(a))))]) };
  const [forA, forB] = roundVars(go, [true, true]);
  // b's next value names a, so b is made from a; a's reads a field of b, which is no thunk: a thunk that
  // holds one holds no thunk of a round before, and a is not made from b
  expect(forA!.made).toEqual([a, b]);
  expect(forB!.made).toEqual([b]);
  // the parts of a parameter are the fields of that parameter only
  expect(forA!.parts).toEqual([]);
  expect(forB!.parts).toEqual([field]);
  // the round has read b, not a: a's next value stays a thunk
  expect(argKind(nextA, cxOf({ thunk: [a, b] }), forA)).toBe("thunk");
  expect(argKind(nextA, cxOf({ thunk: [] }), forA)).toBe("thunk");
});

test("argKind: a constant, a variable, a cheap value, a thunk and why", () => {
  const cx = cxOf({ thunk: [q] });
  expect(argKind(lit(3), cx)).toBe("const");
  expect(argKind(ref(q), cx)).toBe("pass");
  expect(argKind(prim("add", ref(p), lit(1)), cx)).toBe("now");
  const b: Budget = { n: CHEAP_MAX };
  expect(argKind(prim("add", ref(q), lit(1)), cx, undefined, b)).toBe("thunk");
  expect(b.why).toBe("it forces a value that may be a thunk");
  // the matched value under its own name is a value at hand, though the Match is on a variable that may hold a thunk
  const t = fresh(u, "", U32);
  expect(argKind(prim("add", ref(t), lit(1)), cx)).toBe("now");
  // and a read of it is no read of that variable: at a Jump it is not computed in the round
  expect(argKind(prim("mul", ref(t), ref(t)), cx, { made: [q], parts: [] })).not.toBe("round");
  expect(argKind(prim("add", ref(q), lit(1)), cx, { made: [q], parts: [] })).toBe("round");
});

test("cheap: what is not, and the first reason", () => {
  const why = (n: Node, w: World = {}): string | undefined => {
    const b: Budget = { n: CHEAP_MAX };
    return cheap(n, b, cxOf(w)) ? undefined : b.why;
  };
  expect(why(prim("add", ref(p), lam(prim("slow", ref(p)))))).toBeUndefined();
  expect(why(prim("slow", ref(p)))).toBe("it is slow");
  expect(why({ $: "Fail", ty: U32 })).toBe("it may stop the program");
  expect(why({ $: "Apply", f: ref(p), args: [], ty: U32 })).toBe("it calls a closure");
  expect(why(call("g", ref(p)))).toBe("it calls g");
  expect(why(call("g", ref(p)), { steps: { g: 5 } })).toBeUndefined();
  // an argument for a lazy parameter that is not cheap is a thunk, and a thunk is cheap to make
  expect(why(call("g", prim("slow", ref(p))), { steps: { g: 5 }, lazy: { g: [true] } })).toBeUndefined();
  expect(why(call("g", prim("slow", ref(p))), { steps: { g: 5 } })).toBe("it is slow");
});

test("cheap: the steps of a value, a called def's body among them, are at most CHEAP_MAX", () => {
  const left = (n: Node, w: World = {}): number => {
    const b: Budget = { n: CHEAP_MAX };
    cheap(n, b, cxOf(w));
    return b.n;
  };
  expect(left(prim("add", ref(p), lit(1)))).toBe(CHEAP_MAX - 3);
  expect(left(call("g", ref(p)), { steps: { g: 5 } })).toBe(CHEAP_MAX - 7);
  const chain = (k: number): Node => (k === 0 ? ref(p) : prim("add", chain(k - 1), lit(1)));
  const b: Budget = { n: CHEAP_MAX };
  expect(cheap(chain(31), { n: CHEAP_MAX }, cxOf())).toBe(true);
  expect(cheap(chain(32), b, cxOf())).toBe(false);
  expect(b.why).toContain(`more than ${CHEAP_MAX} operations`);
});

test("cheap: a match by what its tests and the fields it reads cost", () => {
  const ok = (n: Node): boolean => cheap(n, { n: CHEAP_MAX }, cxOf());
  const [h, t] = [v("h"), v("t")];
  expect(ok(match(p, [ctor("Nil", [], lit(0)), ctor("Cons", [h, t], ref(h))]))).toBe(true);
  expect(ok(match(p, [ctor("SNil", [], lit(0)), ctor("SCon", [h, t], lit(1))]))).toBe(false);
  // One arm: no test; the field is read only if the body uses it.
  expect(ok(match(p, [ctor("SCon", [h, t], lit(1))]))).toBe(true);
  expect(ok(match(p, [ctor("SCon", [h, t], ref(h))]))).toBe(false);
  expect(ok(match(p, [row(0, lit(1)), row(1, lit(2))], "U32"))).toBe(true);
  expect(ok(match(p, [row(0, lit(1)), row(1, lit(2))], "F32"))).toBe(false);
  // a Nat's row gives its predecessor; a word's row its head and tail, which are not cheap; the whole word is
  expect(ok(match(p, [row(0, lit(1)), row(1, ref(h), [h])], "Nat"))).toBe(true);
  expect(ok(match(p, [row(0, lit(1), [], 1), row(1, ref(h), [h, t], 1)], "U32"))).toBe(false);
  expect(ok(match(p, [row(0, ref(h), [h], 0)], "U32"))).toBe(true);
});

// f(a, b) = if a then b else 0: b is lazy.
function defs(more: (f: DefIn) => DefIn[]): DefIn[] {
  const [a, b] = [v("a"), v("b")];
  const f: DefIn = { id: "f", params: [a, b], body: prim("if", ref(a), ref(b), lit(0)), loop: [] };
  return [f, ...more(f)];
}
const def = (id: string, params: Var[], body: Node, rest: Partial<DefIn> = {}): DefIn => ({ id, params, body, loop: [], ...rest });

test("settle: a parameter not always read is lazy; thunked only where a call passes a thunk", () => {
  const x = v("x");
  const cheapCall = settle(defs(() => [def("g", [x], call("f", ref(x), prim("add", ref(x), lit(1))))]), ops, 10);
  expect(cheapCall.lazy.get("f")).toEqual([false, true]);
  expect(cheapCall.thunked.get("f")).toEqual([false, false]);
  expect(cheapCall.lazy.get("g")).toEqual([false]);
  const slowCall = settle(defs(() => [def("g", [x], call("f", ref(x), prim("slow", ref(x))))]), ops, 10);
  expect(slowCall.thunked.get("f")).toEqual([false, true]);
  // a call inside a function value counts too
  const inLam = settle(defs(() => [def("g", [x], lam(call("f", ref(x), prim("slow", ref(x)))))]), ops, 10);
  expect(inLam.thunked.get("f")).toEqual([false, true]);
});

test("settle: a variable that may hold a thunk, passed on, makes the next parameter one that may", () => {
  const [x, y, z] = [v("x"), v("y"), v("z")];
  // h(x, y) = f(x, y): y is lazy in h; k passes h a thunk, so h passes f one
  const all = defs(() => [def("h", [x, y], call("f", ref(x), ref(y))), def("k", [z], call("h", ref(z), prim("slow", ref(z))))]);
  const r = settle(all, ops, 10);
  expect(r.lazy.get("h")).toEqual([false, true]);
  expect(r.thunked.get("h")).toEqual([false, true]);
  expect(r.thunked.get("f")).toEqual([false, true]);
  // without k nobody passes a thunk
  expect(settle(all.slice(0, 2), ops, 10).thunked.get("f")).toEqual([false, false]);
});

test("settle: the defs that are cheap to call: no loop, no def that calls itself, none that reads what may be a thunk", () => {
  const [x, y, n, acc] = [v("x"), v("y"), v("n"), v("acc")];
  const r = settle(
    defs(() => [
      def("inc", [x], prim("add", ref(x), lit(1))),
      def("twice", [y], call("inc", call("inc", ref(y)))),
      def("rec", [n], prim("if", ref(n), call("rec", ref(n)), lit(0))),
      def("go", [n, acc], prim("if", ref(n), jump(0, ref(n), ref(acc)), ref(acc)), { loop: ["go"] }),
      def("user", [x], call("f", ref(x), prim("slow", ref(x)))),
    ]),
    ops,
    10,
  );
  expect(r.steps.get("inc")).toBe(3);
  // each call: its def's steps and one; and y
  expect(r.steps.get("twice")).toBe(4 + 4 + 1);
  expect(r.steps.has("rec")).toBe(false);
  expect(r.steps.has("go")).toBe(false);
  // f reads b, which user passes a thunk
  expect(r.steps.has("f")).toBe(false);
  expect(r.steps.has("user")).toBe(false);
});

test("settle: a loop's accumulator that a caller passes a thunk is computed each round, and stays lazy", () => {
  const [n, acc, x] = [v("n"), v("acc"), v("x")];
  // go(n, acc) = match n: 0: 0; else go(n - 1, acc + 1): the first arm does not read acc
  const go = def("go", [n, acc], match(n, [row(0, lit(0)), row(1, jump(0, prim("sub", ref(n), lit(1)), prim("add", ref(acc), lit(1))))], "U32"), { loop: ["go"] });
  const r = settle([go, def("start", [x], call("go", ref(x), prim("slow", ref(x))))], ops, 10);
  expect(r.lazy.get("go")).toEqual([false, true]);
  expect(r.thunked.get("go")).toEqual([false, true]);
  // the Jump's own argument is no thunk: only start's is
  const alone = settle([go], ops, 10);
  expect(alone.lazy.get("go")).toEqual([false, true]);
  expect(alone.thunked.get("go")).toEqual([false, false]);
});

test("cheap: an unread pattern field costs nothing; each field the arm reads costs two steps", () => {
  const left = (n: Node): number => {
    const b: Budget = { n: CHEAP_MAX };
    expect(cheap(n, b, cxOf())).toBe(true);
    return b.n;
  };
  const [h, t] = [v("h"), v("t")];
  // The scrutinee costs one, the arm two, and its bare body one; only a read field costs two more.
  expect(left(match(p, [ctor("Cons", [h, t], lit(1))]))).toBe(CHEAP_MAX - 1 - 2 - 1);
  expect(left(match(p, [ctor("Cons", [h, t], ref(h))]))).toBe(CHEAP_MAX - 1 - 2 - 2 - 1);
});

test("settle: a def that calls itself settles; the call that goes round is a thunk, never computed early", () => {
  // discard(x) = 7; again(n) = match n: 0: 0; else discard(again(n - 1))
  const [x, n, pn] = [v("x"), v("n"), v("pn")];
  const inner = call("again", ref(pn));
  const again = def("again", [n], match(n, [row(0, lit(0)), row(1, call("discard", inner), [pn])], "Nat"));
  const r = settle([def("discard", [x], lit(7)), again], ops, 10);
  expect(r.lazy.get("discard")).toEqual([true]);
  expect(r.thunked.get("discard")).toEqual([true]);
  expect(r.why.get("discard")![0]).toEqual({ from: "again" });
  // again is cheap to call from a def given after it: it makes a thunk and calls discard
  expect(r.steps.has("again")).toBe(true);
  const seen = (self: string): StrictCx => ({ ops, lazy: (d) => r.lazy.get(d) ?? [], thunk: () => false, steps: stepsSeen(r, self) });
  expect(argKind(inner, seen("again"))).toBe("thunk");
  expect(argKind(inner, seen("later"))).toBe("thunk");
  const all = settle([def("discard", [x], lit(7)), again, def("later", [v("m")], call("discard", call("again", lit(3))))], ops, 10);
  expect(argKind(call("again", lit(3)), { ...seen("later"), steps: stepsSeen(all, "later") })).toBe("now");
});

test("settle: a def given after its caller is not cheap for that caller, in the analysis and for the lowering alike", () => {
  const x = v("x");
  const arg = call("source");
  const late = settle([def("discard", [x], lit(7)), def("start", [], call("discard", arg)), def("source", [], lit(7))], ops, 10);
  expect(late.thunked.get("discard")).toEqual([true]);
  expect(argKind(arg, { ops, lazy: () => [], thunk: () => false, steps: stepsSeen(late, "start") })).toBe("thunk");
  const early = settle([def("discard", [x], lit(7)), def("source", [], lit(7)), def("start", [], call("discard", arg))], ops, 10);
  expect(early.thunked.get("discard")).toEqual([false]);
  expect(argKind(arg, { ops, lazy: () => [], thunk: () => false, steps: stepsSeen(early, "start") })).toBe("now");
});

test("settle: a parameter read only by an argument that is computed in the round stays lazy", () => {
  // go(n, k, acc) = match n: 0: k; else go(n - 1, 0, acc + k): the source needs k only when n is 0
  const [n, k, acc, x] = [v("n"), v("k"), v("acc"), v("x")];
  const go = def("go", [n, k, acc], match(n, [row(0, ref(k)), row(1, jump(0, prim("sub", ref(n), lit(1)), lit(0), prim("add", ref(acc), ref(k))))], "U32"), { loop: ["go"] });
  const r = settle([go, def("start", [x], call("go", ref(x), prim("slow", ref(x)), prim("slow", ref(x))))], ops, 10);
  expect(r.lazy.get("go")).toEqual([false, true, true]);
});

test("settle: the witness of a thunk is the first call found that passes one", () => {
  const [x, y, z] = [v("x"), v("y"), v("z")];
  const all = defs(() => [def("h", [x, y], call("f", ref(x), ref(y))), def("k", [z], call("h", ref(z), prim("slow", ref(z))))]);
  const r = settle(all, ops, 10);
  expect(r.why.get("h")![1]).toEqual({ from: "k" });
  expect(r.why.get("f")![1]).toEqual({ from: "h" });
  expect(r.why.get("f")![0]).toBeUndefined();
});

test("bodyLowered: a def that only signals is lowered as an arm of a def of its loop that does not", () => {
  const stub = (d: string): boolean => d.startsWith("stub");
  expect(bodyLowered(stub, "f", [])).toBe(true);
  expect(bodyLowered(stub, "stub", [])).toBe(false);
  expect(bodyLowered(stub, "stub", ["stub", "peer"])).toBe(true);
  expect(bodyLowered(stub, "peer", ["stub", "peer"])).toBe(true);
  // a loop of signals only: nobody lowers an arm
  expect(bodyLowered(stub, "stub", ["stub"])).toBe(false);
  expect(bodyLowered(stub, "stub1", ["stub1", "stub2"])).toBe(false);
});

test("STRICT_OPS: F32.read reads its string and is not cheap, whatever its entry in the printer's tables", () => {
  const read = prim("f32_read", ref(p)) as Extract<Node, { $: "Prim" }>;
  expect(STRICT_OPS.reads(read, 0)).toBe(true);
  expect(STRICT_OPS.steps(read)).toBe("it reads a number out of a string");
});
