import { afterEach, beforeEach, expect, test } from "bun:test";
import "../src/emit-cl.ts"; // Initialize the emitter before importing its codegen modules.
import { printForm, readLisp, type Form } from "../src/codegen/def-text.ts";
import { expandDefbend } from "../src/codegen/expand-defbend.ts";
import { CL_RUNTIME } from "../src/runtime/runtime.ts";
import { positionalSlotReasons } from "../src/codegen/loop-slots.ts";
import { showLoop } from "../src/codegen/print.ts";
import { showDef } from "../src/codegen/print-def.ts";
import { layoutDef } from "../src/codegen/print-layout.ts";
import { showFrameLoop } from "../src/codegen/print-frames.ts";
import { sx_parse } from "../src/codegen/lisp-forms.ts";
import { C } from "../src/context.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Def, Node, Param, Unit } from "../src/ir/node.ts";
import { ANY, NAT, U32 } from "../src/ir/types.ts";
import type { Ty } from "../src/ir/types.ts";
import { file_new } from "../src/report.ts";

let previousFile: typeof C.FL;
beforeEach(() => {
  previousFile = C.FL;
  C.FL = file_new({ tlds: {}, ctrs: {}, order: [], hols: 0, tmps: {} });
});
afterEach(() => {
  C.FL = previousFile;
});

function def(u: Unit, id: string, params: Param[], ret: Ty, body: Node, loop: string[] = []): Def {
  const d: Def = { id, module: "", params, ret, body, loop, inline: "no", origin: { def: id, file: "", line: 0, variant: null } };
  u.defs.set(id, d);
  return d;
}

test("prints the cell's type first in a $r twin's ftype", () => {
  const previousUnit = C.UNIT;
  const u = (C.UNIT = unitNew());
  try {
    const record: Ty = { k: "adt", id: "Record", args: [] };
    u.types.set("Record", { id: "Record", module: "", kind: "type", params: 0, ctors: ["RecordCell"] });
    u.ctors.set("RecordCell", { id: "RecordCell", type: "Record", rep: "struct", fields: [{ name: "x", ty: U32 }] });
    C.FL.ids.set("$build$r", "$build$r");
    const cell = fresh(u, "$cell", record);
    const x = fresh(u, "x", U32);
    const d = def(u, "build$r", [{ v: cell }, { v: x }], record, ref(cell));
    expect(showDef(u, d).split("\n")[0]).toBe("(defbend $build$r (($cell record) (x bend-u32)) record");
  } finally {
    C.UNIT = previousUnit;
  }
});

test("lays out nested bindings and clauses without re-spelling reader tokens", () => {
  const name = "|a symbol with spaces and an escaped \\\\ slash|";
  const quoted = "'(#\\; #xFf `(,x) #'(lambda (p) p) \"keep  both spaces\")";
  const input = `(defbend (Example :inline) ((x t)) *
    (cond ((test x) x)
          (t (let* ((a ${name}) (b (combine x ${quoted})))
               (use a b ${quoted})))))`;
  const text = layoutDef(input);
  const expected = `(defbend (Example :inline) ((x t)) *
    (if (test x) x (let* ((a ${name}) (b (combine x ${quoted}))) (use a b ${quoted}))))`;
  expect([...readLisp(text)].map(({ form }) => form)).toEqual([...readLisp(expected)].map(({ form }) => form));
  expect(text).toContain("  (if (test x)\n    x\n    (let* (\n        (a ");
  expect(text).toContain("        (b (combine ");
});

test("layout keeps the entire signature on one line", () => {
  const header = "(defbend (" + "f".repeat(150) + " :inline) ((" + "p".repeat(150) + " bend-u32)) (values bend-u32 bend-nat)";
  expect(layoutDef(header + " (values 1 2))")).toBe(header + "\n  (values 1 2))\n");
});

const layBody = (body: string) =>
  layoutDef("(defbend f () * " + body + ")")
    .split("\n")
    .slice(1, -1);

test("width never breaks an atom, a call, or a call containing only a flat block", () => {
  const arg = '"' + "x".repeat(2200) + '"';
  const body = "(call first (inner " + arg + ") (if p a b) last)";
  expect(layBody(body)).toEqual(["  " + body + ")"]);
});

test("a block breaks for a nested block, even through a flat call", () => {
  expect(layBody("(if p (call (if q a b)) c)")).toEqual(["  (if p", "    (call (if q a b))", "    c))"]);
  expect(layBody("(cond ((test x) (if p a b) x) (t (otherwise x)))")).toEqual(["  (cond", "    ((test x)", "      (if p a b)", "      x)", "    (t (otherwise x))))"]);
  expect(layBody("(cl:ecase x ((1 2) (if p a b) x) (3 a))")).toEqual(["  (cl:ecase x", "    ((1 2)", "      (if p a b)", "      x)", "    (3 a)))"]);
});

test("only multiple bindings force a block with no nested block to break", () => {
  const arg = "x".repeat(150);
  for (const op of ["let", "let*", "cl:let"]) {
    const body = "(" + op + " ((v (make " + arg + "))) (use v))";
    expect(layBody(body)).toEqual(["  " + (op === "let*" ? body.replace("(let* ", "(let ") : body) + ")"]);
    expect(layBody("(" + op + " ((v (make " + arg + ")) (w 0)) (use v) (use w))")).toEqual(["  (" + op + " (", "      (v (make " + arg + "))", "      (w 0))", "    (use v)", "    (use w)))"]);
  }
  for (const op of ["multiple-value-bind", "cl:multiple-value-bind"]) {
    const body = "(" + op + " (v) (produce " + arg + ") (use v))";
    expect(layBody(body)).toEqual(["  " + body + ")"]);
    expect(layBody("(" + op + " (a b) (produce " + arg + ") (use a b))")).toEqual(["  (" + op + " (", "      a", "      b)", "    (produce " + arg + ")", "    (use a b)))"]);
  }
  const local = "(flet ((a () a) (b () b)) (use a b))";
  expect(layBody(local)).toEqual(["  " + local + ")"]);
});

test("layout recognizes every block family", () => {
  for (const body of [
    "(let ((v 0)) (if p v 0))",
    "(let* ((v 0)) (if p v 0))",
    "(if p (if q a b) c)",
    "(cond (p (if q a b)) (q c))",
    "(cl:case p (1 (if q a b)) (2 c))",
    "(cl:ecase p (1 (if q a b)) (2 c))",
    "(multiple-value-bind (v) (produce) (if p v 0))",
    "(lambda (x) (if p x 0))",
    "(flet ((f (x) (if p x 0))) (f a))",
    "(labels ((f (x) (if p x 0))) (f a))",
    "(macrolet ((f (x) (if p x 0))) (f a))",
    "(cl:progn a (if p x 0))",
    "(progn a (if p x 0))",
    "(cl:prog ((v 0)) tag (if p v 0))",
    "(tagbody tag (if p a b))",
    "(tail-loop (x) (if p (again x) (done x)))",
    "(collect-loop (x) (if p (collect x) (done x)))",
    "(buffer-loop (x) (if p (again x) (done x)))",
    "(frame-loop (x) * (yield x) (resume (x) (done x)))",
  ]) {
    expect(layBody(body).length, body).toBeGreaterThan(1);
  }
  const frame = "(frame-loop (x) * (yield x) (resume (x) (if p (done x) (again x))))";
  expect(layBody(frame)).toEqual(["  (frame-loop (x) *", "    (yield x)", "    (resume (x)", "      (if p (done x) (again x)))))"]);
  expect(layBody("(if p (call '(let ((a 1) (b 2)) a)) (call b))")).toEqual(["  (if p (call '(let ((a 1) (b 2)) a)) (call b)))"]);
});

test("a broken block splits every argument of enclosing calls and initializers", () => {
  const inner = "(first (let ((a 1) (b 2)) (pair a b)) last)";
  expect(layBody("(the t " + inner + ")")).toEqual(["  (the", "    t", "    (first", "      (let (", "          (a 1)", "          (b 2))", "        (pair a b))", "      last)))"]);
  expect(layBody("(let ((v " + inner + ")) (use v))")).toEqual(["  (let (", "      (v", "        (first", "          (let (", "              (a 1)", "              (b 2))", "            (pair a b))", "          last)))", "    (use v)))"]);
});

test("renaming a call or a binding never moves its continuation", () => {
  const make = (op: string, v: string) => layBody("(" + op + " first (let ((" + v + " 1) (b 2)) (pair " + v + " b)) last)");
  const before = make("short-call", "old-variable");
  const longCall = "f".repeat(150),
    longVar = "v".repeat(150);
  expect(make(longCall, longVar)).toEqual(before.map((line) => line.replace("short-call", longCall).replace("old-variable", longVar)));
});

test("layout fixes the image multiple-value-bind pattern verbatim", () => {
  const input = `(defbend ($lex_q2_go :inline) ((_same_0 boolean) (_st_0 st) (_cc_0 bend-u32) (_kind_0 qkind)) st
  (cond
    (_same_0 ($lex_multi _st_0 _kind_0))
    (t
     (multiple-value-bind (_t_0 _t_1 _t_2 _t_3 _t_4 _t_5 _t_6 _t_7 _t_8 _t_9 _t_10 _t_11 _t_12 _t_13 _t_14) ($val_take$mv
                                                                                                           _st_0
                                                                                                              (make-vstr
                                                                                                                (bstr-store
                                                                                                              ""
                                                                                                                )
                                                                                                              ))
       ($bare_hold$s0 _t_0
                      _t_1
                      _t_2
                      _t_3
                      _t_4
                      _t_5
                      _t_6
                      _t_7
                      _t_8
                      _t_9
                      _t_10
                      _t_11
                      _t_12
                      _t_13
                      _t_14
                      _cc_0
                      t)))))`;
  const text = layoutDef(input);
  const [source] = readLisp(input);
  const expected = source!.form as Form[];
  const [, yes, no] = expected[4] as Form[][];
  expected[4] = ["if", yes![0]!, yes![1]!, no![1]!];
  expect([...readLisp(text)].map(({ form }) => form)).toEqual([expected]);
  expect(text.split("\n").slice(3, 10)).toEqual(["    (multiple-value-bind (", "        _t_0", "        _t_1", "        _t_2", "        _t_3", "        _t_4", "        _t_5"]);
  expect(text).toContain('      ($val_take$mv _st_0 (make-vstr (bstr-store "")))');
  expect(text).toContain("      ($bare_hold$s0 _t_0 _t_1 _t_2 _t_3 _t_4 _t_5 _t_6 _t_7 _t_8 _t_9 _t_10 _t_11 _t_12 _t_13 _t_14 _cc_0 t)");
});

test("prints a plain def", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const d = def(u, "print_plain", [{ v: x }], U32, ref(x));
  expect(showDef(u, d)).toBe(`(defbend $print_plain ((_x_0 bend-u32)) bend-u32
  _x_0)
`);
});

test("prints each result type of a multiple-value def", () => {
  const u = unitNew();
  const ret: Ty = { k: "values", of: [U32, NAT] };
  const d = def(u, "print_values", [], ret, {
    $: "Values",
    vals: [
      { $: "Lit", value: 3, ty: U32 },
      { $: "Lit", value: 5, ty: NAT },
    ],
    ty: ret,
  });
  expect(showDef(u, d)).toBe(`(defbend $print_values () (values bend-u32 bend-nat)
  (values 3 5))
`);
});

test("prints a single-arm loop with slot parameters and its ftype", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const a = fresh(u, "_x_0", U32);
  const d = def(u, "print_loop", [{ v: x }], U32, { $: "Loop", arms: [{ params: [{ v: a }], body: ref(a) }], entry: 0, inits: [ref(x)], ty: U32 }, ["print_loop"]);
  expect(showDef(u, d)).toBe(`(defbend $print_loop ((_x_0 bend-u32)) bend-u32
  (tail-loop (_x_0) (done _x_0)))
`);
});

test("prints a single-arm loop's parameter types in the head, not in the body", () => {
  const u = unitNew();
  const [x, a] = [fresh(u, "x", U32), fresh(u, "a", U32)];
  const [y, b] = [fresh(u, "y", NAT), fresh(u, "b", NAT)];
  const d = def(
    u,
    "print_typed_loop",
    [{ v: x }, { v: y }],
    U32,
    {
      $: "Loop",
      entry: 0,
      ty: U32,
      inits: [ref(x), ref(y)],
      arms: [{ params: [{ v: a }, { v: b }], body: { $: "Jump", to: 0, args: [ref(a), ref(b)], ty: U32 } }],
    },
    ["print_typed_loop"],
  );
  const text = showDef(u, d);
  expect(text.split("\n")[0]).toBe("(defbend $print_typed_loop ((a bend-u32) (b bend-nat)) bend-u32");
  expect(text).not.toContain("(declare (type");
});

test("keeps a plain def's ignorable parameters under slot names in a frame loop", () => {
  const u = unitNew();
  const [x, y, a, b, r] = ["x", "y", "a", "b", "$r"].map((hint) => fresh(u, hint, U32));
  const d = def(u, "print_frame_loop", [{ v: x! }, { v: y! }], U32, {
    $: "Loop",
    entry: 0,
    ty: U32,
    inits: [ref(x!), ref(y!)],
    frames: { r: r!, sites: [{ saved: [a!], hole: ref(a!) }] },
    arms: [
      {
        params: [{ v: a! }, { v: b! }],
        body: {
          $: "Jump",
          to: 0,
          frame: 0,
          args: [1, 2].map((value): Node => ({ $: "Lit", value, ty: U32 })),
          ty: U32,
        },
      },
    ],
  });
  expect(positionalSlotReasons(d.body as Extract<Node, { $: "Loop" }>)).toEqual({ captured: false, rebound: true, conflicting: false, positional: false });
  const text = showDef(u, d);
  expect(text.split("\n").slice(0, 2)).toEqual(["(defbend $print_frame_loop (($0 bend-u32) ($1 bend-u32)) bend-u32", "  (declare (ignorable $1))"]);
  expect(text).not.toContain("(declare (type");
  expect(text).toContain("(cl:progn (save (a)) (again 1 2))");
  expect(text).toContain("(resume ((a bend-u32)) (yield a))");
});

type Loop = Extract<Node, { $: "Loop" }>;
const singleLoop = (params: Param[], body: Node): Loop => ({ $: "Loop", entry: 0, ty: body.ty, inits: params.map(({ v }) => ref(v)), arms: [{ params, body }] });

test("a lambda that reads an arm parameter keeps fresh per-round aliases", () => {
  const u = unitNew();
  const a = fresh(u, "a", U32);
  const x = fresh(u, "x", U32);
  const loop = singleLoop([{ v: a }], { $: "Lam", params: [x], body: ref(a), ty: ANY });
  expect(positionalSlotReasons(loop)).toEqual({ captured: true, rebound: false, conflicting: false, positional: false });
  expect(showLoop(loop)).toContain("(tail-loop ($0)\n    (let* ((a $0))");
});

test("a Let with a different variable but the same printed name keeps positional slots", () => {
  const u = unitNew();
  const a = fresh(u, "a", U32);
  const shadow = fresh(u, "a", U32);
  const loop = singleLoop([{ v: a }], { $: "Let", v: shadow, val: ref(a), body: ref(shadow), ty: U32 });
  expect(positionalSlotReasons(loop)).toEqual({ captured: false, rebound: true, conflicting: false, positional: false });
  expect(showLoop(loop)).toContain("(tail-loop ($0)\n    (let* ((a $0)\n          (a a))");
});

test("duplicate parameter names keep positional slots", () => {
  const u = unitNew();
  const a = fresh(u, "a", U32);
  const b = fresh(u, "a", U32);
  const loop = singleLoop([{ v: a }, { v: b }], ref(b));
  expect(positionalSlotReasons(loop)).toEqual({ captured: false, rebound: false, conflicting: true, positional: false });
  expect(showLoop(loop)).toContain("(tail-loop ($0 $1)\n    (let* ((a $0)\n          (a $1))");
});

test("an early alias that shadows a later old slot keeps positional slots", () => {
  const u = unitNew();
  const a = fresh(u, "$1", U32);
  const b = fresh(u, "b", U32);
  const loop = singleLoop([{ v: a }, { v: b }], ref(b));
  expect(positionalSlotReasons(loop)).toEqual({ captured: false, rebound: false, conflicting: false, positional: true });
  expect(showLoop(loop)).toContain("(tail-loop ($0 $1)\n    (let* (($1 $0)\n          (b $1))");
});

test("a loop's own slots and its leading Let have their own bindings", () => {
  const u = unitNew();
  const a = fresh(u, "a", U32);
  const own = fresh(u, "own", U32);
  const local = fresh(u, "local", U32);
  const init: Node = { $: "Lit", value: 7, ty: U32 };
  const loop: Loop = { ...singleLoop([{ v: a }, { v: own }], { $: "Let", v: local, val: ref(own), body: ref(local), ty: U32 }), own: 1, inits: [ref(a), init] };
  expect(positionalSlotReasons(loop)).toEqual({ captured: false, rebound: false, conflicting: false, positional: false });
  expect(showLoop(loop)).toBe(["(let ((own 7))", "    (declare (type bend-u32 own))", "    (tail-loop (a own)", "    (let* ((local own))", "        (done local))))"].join("\n"));
});

test("prints a loop shared by several defs: its ftype, and each arm's reads of the slots typed", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const a = fresh(u, "_x_0", U32);
  const b = fresh(u, "_y_0", U32);
  const arms = [
    { params: [{ v: a }], body: { $: "Jump", to: 1, args: [ref(a)], ty: U32 } },
    { params: [{ v: b }], body: ref(b) },
  ] satisfies Extract<Node, { $: "Loop" }>["arms"];
  const d = def(u, "print_mutual", [{ v: x }], U32, { $: "Loop", arms, entry: 0, inits: [ref(x)], ty: U32 }, ["print_mutual", "print_other"]);
  const [actual] = readLisp(showDef(u, d));
  const [expected] = readLisp(`(defbend ($print_mutual :shared-slots) (($0 bend-u32)) bend-u32
  (let (($pc 0))
    (cl:prog ()
     :loop
      (cl:ecase $pc
      (0
       (let ((_x_0 (the bend-u32 $0)))
        (cl:progn (cl:psetq $0 _x_0 $pc 1) (cl:go :loop))))
      (1
       (let ((_y_0 (the bend-u32 $0)))
        (cl:return _y_0)))))))
`);
  expect(actual?.form).toEqual(expected?.form);
});

test("prints an ends frame as a round, and a value frame as a round that ends in a value", () => {
  const u = unitNew();
  const [n, v, r] = [fresh(u, "n", U32), fresh(u, "v", U32), fresh(u, "$r", U32)];
  const zero: Node = { $: "Lit", value: 0, ty: U32 };
  const jump: Extract<Node, { $: "Jump" }> = { $: "Jump", to: 0, args: [ref(n)], ty: U32 };
  const choose = (on: Node, ifZero: Node, other: Node): Node => ({
    $: "Match",
    on,
    arms: [
      { pat: { k: "lit", value: 0, bits: 32 }, body: ifZero },
      { pat: { k: "default" }, body: other },
    ],
    ty: U32,
  });
  const hole: Node = { $: "Let", v, val: ref(r), body: choose(ref(v), jump, ref(v)), ty: U32 };
  const site = { ends: true as const, saved: [n], hole };
  const arm = { params: [{ v: n }], body: { ...jump, frame: 0 } };
  const loop: Extract<Node, { $: "Loop" }> = {
    $: "Loop",
    arms: [arm],
    entry: 0,
    inits: [zero],
    ty: U32,
    frames: { r, sites: [site] },
  };
  const [prog] = sx_parse(showFrameLoop(loop));
  if (!Array.isArray(prog)) throw new Error("expected a frame-loop form");
  expect(prog.slice(0, 3)).toEqual(["frame-loop", ["$0"], "$r"]);
  expect(prog.slice(4)).toEqual([
    [
      "resume",
      [["n", "bend-u32"]],
      [
        "let*",
        [["v", "$r"]],
        [
          "cond",
          [
            ["=", "v", "0"],
            ["again", "n"],
          ],
          ["t", ["yield", "v"]],
        ],
      ],
    ],
  ]);

  const mixed: typeof loop = {
    ...loop,
    arms: [{ ...arm, body: choose(ref(n), { ...jump, frame: 1 }, arm.body) }],
    frames: { r, sites: [site, { saved: [], hole: ref(r) }] },
  };
  const both = sx_parse(showFrameLoop(mixed))[0]!;
  if (!Array.isArray(both)) throw new Error("expected a frame-loop form");
  // Each resume ends on its own, including the value frame with a typed read of $r.
  expect(both.slice(4)).toEqual([prog[4], ["resume", [], ["yield", ["cl:let", [["$r", ["the", "bend-u32", "$r"]]], "$r"]]]]);
  expect(JSON.stringify(both[3])).toContain(JSON.stringify(["save", "1", []]));
  expect(JSON.stringify(both[3])).toContain(JSON.stringify(["save", "0", ["n"]]));
});

test("SBCL and expandDefbend agree on top-level forms and declaration order", () => {
  const u = unitNew();
  const x = fresh(u, "x", ANY);
  const d = def(u, "expand_plain", [{ v: x }], ANY, ref(x));
  const plain = showDef(u, d);
  u.inline.inline.add(d.id);
  const inline = showDef(u, d);
  u.inline.inline.delete(d.id);
  u.inline.kept.add(d.id);
  const kept = showDef(u, d);
  expect(plain).toContain("(defbend $expand_plain ((x t)) t");
  expect(inline).toContain("(defbend ($expand_plain :inline)");
  expect(kept).toContain("(defbend ($expand_plain :inline :kept)");

  const a = fresh(u, "a", U32);
  const n = fresh(u, "n", U32);
  const loop = def(
    u,
    "expand_loop",
    [{ v: n }],
    U32,
    {
      $: "Loop",
      entry: 0,
      ty: U32,
      inits: [ref(n)],
      arms: [{ params: [{ v: a }], body: { $: "Jump", to: 0, args: [ref(a)], ty: U32 } }],
    },
    ["expand_loop"],
  );
  const loopText = showDef(u, loop);
  expect(loopText).toStartWith("(defbend $expand_loop ((a bend-u32)) bend-u32");
  expect(loopText).not.toContain("(declare (type");
  const stubX = fresh(u, "x", U32);
  const stub = def(u, "expand_stub", [{ v: stubX }], ANY, ref(stubX));
  stub.anyResult = true;
  C.DUP_STUBS.set(stub.id, "duplicate stub");
  let stubText: string;
  try {
    stubText = showDef(u, stub);
  } finally {
    C.DUP_STUBS.delete(stub.id);
  }
  expect(stubText).toContain("((x bend-u32)) *\n  (declare (ignore x))");
  expect(stubText).not.toContain("(declare (type");
  const shared = "(defbend ($expand_shared :shared-slots) (($0 bend-u32)) bend-u32 $0)";
  const annotated = kept.replace(":kept)", ':kept :entry (:from "expand_plain" "fixture:1") (:twin $expand_parent "record parameters split"))');
  const samples = [kept, annotated, plain, inline, loopText, shared, stubText, "(defbend $multi () (values bend-u32 bend-nat) (values 3 5))", ";; bend: expand_plain /fixture.bend:1, public entry\n(defbend expand-plain ((a0 t)) t ($expand_plain a0))"];
  // SBCL in CL-USER omits inherited CL qualifiers and prints () as NIL.
  const sbclSpelling = (form: Form): Form => (typeof form === "string" ? form.replace(/^cl:/, "") : Array.isArray(form) ? (form.length ? form.map(sbclSpelling) : "nil") : form);
  const script =
    runtimeForm("cl:defmacro", "defbend") +
    `\n
    (let ((*print-pretty* nil) (*print-case* :downcase))
      ${samples.map((sample) => `(write (macroexpand-1 '${printForm([...readLisp(sample)][0]!.form)})) (terpri)`).join("\n")})`;
  const actual = [...readLisp(sbclScript(script), true)].map(({ form }) => form);
  const expected = samples.map((sample) => ["progn", ...[...readLisp(expandDefbend(sample), true)].map(({ form }) => sbclSpelling(form))]);
  expect(actual).toEqual(expected);
  expect(actual[1]).toEqual(actual[0]);
  expect(expandDefbend(annotated)).toBe(expandDefbend(kept));
  const expandedBody = (name: string) => {
    for (const expansion of actual) {
      if (!Array.isArray(expansion)) continue;
      const def = expansion.find((form) => Array.isArray(form) && form[0] === "defun" && form[1] === name);
      if (Array.isArray(def)) return def.slice(3);
    }
    throw new Error(`missing expanded definition ${name}`);
  };
  expect(expandedBody("$expand_plain")).toEqual(["x"]);
  expect(expandedBody("$expand_loop")[0]).toEqual(["declare", ["type", "bend-u32", "a"]]);
  expect(expandedBody("$expand_shared")).toEqual(["$0"]);
  expect(expandedBody("$expand_stub").slice(0, 2)).toEqual([
    ["declare", ["type", "bend-u32", "x"]],
    ["declare", ["ignore", "x"]],
  ]);
});

function runtimeForm(op: string, name: string): string {
  const entry = [...readLisp(CL_RUNTIME)].find(({ form }) => Array.isArray(form) && form[0] === op && form[1] === name);
  if (!entry) throw new Error(`missing ${op} ${name} in runtime`);
  return CL_RUNTIME.slice(entry.start, entry.end);
}

function sbclScript(script: string): string {
  const run = Bun.spawnSync([process.env.SBCL || "sbcl", "--script", "/dev/stdin"], { stdin: Buffer.from(script), stdout: "pipe", stderr: "pipe", timeout: 10_000 });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString();
}

test("SBCL checks a defbend parameter type at a non-inlined call", () => {
  const output = sbclScript(`
    ${runtimeForm("deftype", "bend-u32")}
    ${runtimeForm("cl:defmacro", "defbend")}
    (declaim (optimize (speed 3) (safety 1) (debug 0)))
    (defbend f ((x bend-u32)) bend-u32 x)
    (let ((call-f (compile nil '(lambda (x) (declare (notinline f)) (f x)))))
      (assert (= (funcall call-f 17) 17))
      (handler-case (progn (funcall call-f #x100000000) (error "accepted a non-u32 argument"))
        (type-error (condition)
          (assert (= (type-error-datum condition) #x100000000))
          (write-line "TYPE_ERROR"))))`);
  expect(output.trim()).toBe("TYPE_ERROR");
});
