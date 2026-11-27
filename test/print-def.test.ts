import { afterEach, beforeEach, expect, test } from "bun:test";
import "../src/emit-cl.ts"; // Initialize the emitter before importing its codegen modules.
import { printForm, readLisp, type Form } from "../src/codegen/def-text.ts";
import { expandDefbend } from "../src/codegen/expand-defbend.ts";
import { CL_RUNTIME } from "../src/runtime/runtime.ts";
import { showDef } from "../src/codegen/print-def.ts";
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
  const u = C.UNIT = unitNew();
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
  const d = def(u, "print_values", [], ret, { $: "Values", vals: [{ $: "Lit", value: 3, ty: U32 }, { $: "Lit", value: 5, ty: NAT }], ty: ret });
  expect(showDef(u, d)).toBe(`(defbend $print_values () (values bend-u32 bend-nat)
  (values 3 5))
`);
});

test("prints a single-arm loop with slot parameters and its ftype", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const a = fresh(u, "_x_0", U32);
  const d = def(u, "print_loop", [{ v: x }], U32,
    { $: "Loop", arms: [{ params: [{ v: a }], body: ref(a) }], entry: 0, inits: [ref(x)], ty: U32 }, ["print_loop"]);
  expect(showDef(u, d)).toBe(`(defbend $print_loop (($0 bend-u32)) bend-u32
  (tail-loop ($0)
    (let* ((_x_0 $0))
        (done _x_0))))
`);
});

test("declares non-t parameter types at the start of a single-arm loop's body", () => {
  const u = unitNew();
  const [x, a] = [fresh(u, "x", U32), fresh(u, "a", U32)];
  const [y, b] = [fresh(u, "y", NAT), fresh(u, "b", NAT)];
  const d = def(u, "print_typed_loop", [{ v: x }, { v: y }], U32, {
    $: "Loop", entry: 0, ty: U32,
    inits: [ref(x), ref(y)],
    arms: [{ params: [{ v: a }, { v: b }], body: { $: "Jump", to: 0, args: [ref(a), ref(b)], ty: U32 } }],
  }, ["print_typed_loop"]);
  expect(showDef(u, d).split("\n").slice(0, 2)).toEqual([
    "(defbend $print_typed_loop (($0 bend-u32) ($1 bend-nat)) bend-u32",
    "  (declare (type bend-u32 $0) (type bend-nat $1))",
  ]);
});

test("keeps a plain def's ignorable parameters under slot names in a frame loop", () => {
  const u = unitNew();
  const [x, y, a, b, r] = ["x", "y", "a", "b", "$r"].map((hint) => fresh(u, hint, U32));
  const d = def(u, "print_frame_loop", [{ v: x! }, { v: y! }], U32, {
    $: "Loop", entry: 0, ty: U32, inits: [ref(x!), ref(y!)],
    frames: { r: r!, sites: [{ saved: [a!], hole: ref(a!) }] },
    arms: [{ params: [{ v: a! }, { v: b! }], body: {
      $: "Jump", to: 0, frame: 0, args: [1, 2].map((value): Node => ({ $: "Lit", value, ty: U32 })), ty: U32,
    } }],
  });
  const text = showDef(u, d);
  expect(text.split("\n").slice(0, 3)).toEqual([
    "(defbend $print_frame_loop (($0 bend-u32) ($1 bend-u32)) bend-u32",
    "  (declare (type bend-u32 $0) (type bend-u32 $1))",
    "  (declare (ignorable $1))",
  ]);
  expect(text).toContain("(cl:progn (save (a)) (again 1 2))");
  expect(text).toContain("(resume ((a bend-u32)) (yield a))");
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
  const d = def(u, "print_mutual", [{ v: x }], U32,
    { $: "Loop", arms, entry: 0, inits: [ref(x)], ty: U32 }, ["print_mutual", "print_other"]);
  expect(showDef(u, d)).toBe(`(defbend $print_mutual (($0 bend-u32)) bend-u32
  (let (($pc 0))
    (cl:prog ()
     :loop
      (cl:ecase $pc
      (0
       (let* ((_x_0 (the bend-u32 $0)))
        (cl:progn (cl:psetq $0 _x_0 $pc 1) (cl:go :loop))))
      (1
       (let* ((_y_0 (the bend-u32 $0)))
        (cl:return _y_0)))))))
`);
});

test("prints an ends frame as a round, and a value frame as a round that ends in a value", () => {
  const u = unitNew();
  const [n, v, r] = [fresh(u, "n", U32), fresh(u, "v", U32), fresh(u, "$r", U32)];
  const zero: Node = { $: "Lit", value: 0, ty: U32 };
  const jump: Extract<Node, { $: "Jump" }> = { $: "Jump", to: 0, args: [ref(n)], ty: U32 };
  const choose = (on: Node, ifZero: Node, other: Node): Node => ({
    $: "Match", on, arms: [{ pat: { k: "lit", value: 0, bits: 32 }, body: ifZero }, { pat: { k: "default" }, body: other }], ty: U32,
  });
  const hole: Node = { $: "Let", v, val: ref(r), body: choose(ref(v), jump, ref(v)), ty: U32 };
  const site = { ends: true as const, saved: [n], hole };
  const arm = { params: [{ v: n }], body: { ...jump, frame: 0 } };
  const loop: Extract<Node, { $: "Loop" }> = {
    $: "Loop", arms: [arm], entry: 0, inits: [zero], ty: U32, frames: { r, sites: [site] },
  };
  const [prog] = sx_parse(showFrameLoop(loop));
  if (!Array.isArray(prog)) throw new Error("expected a frame-loop form");
  expect(prog.slice(0, 3)).toEqual(["frame-loop", ["$0"], "$r"]);
  expect(prog.slice(4)).toEqual([["resume", [["n", "bend-u32"]],
    ["let*", [["v", "$r"]], ["cond", [["=", "v", "0"], ["again", "n"]], ["t", ["yield", "v"]]]]]]);

  const mixed: typeof loop = {
    ...loop, arms: [{ ...arm, body: choose(ref(n), { ...jump, frame: 1 }, arm.body) }],
    frames: { r, sites: [site, { saved: [], hole: ref(r) }] },
  };
  const both = sx_parse(showFrameLoop(mixed))[0]!;
  if (!Array.isArray(both)) throw new Error("expected a frame-loop form");
  // Each resume ends on its own, including the value frame with a typed read of $r.
  expect(both.slice(4)).toEqual([prog[4],
    ["resume", [], ["yield", ["cl:let", [["$r", ["the", "bend-u32", "$r"]]], "$r"]]]]);
  expect(JSON.stringify(both[3])).toContain(JSON.stringify(["save", "1", []]));
  expect(JSON.stringify(both[3])).toContain(JSON.stringify(["save", "0", ["n"]]));
});

test("SBCL expands defbend to the old top-level forms in order", () => {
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
  const loop = def(u, "expand_loop", [{ v: n }], U32, {
    $: "Loop", entry: 0, ty: U32, inits: [ref(n)],
    arms: [{ params: [{ v: a }], body: { $: "Jump", to: 0, args: [ref(a)], ty: U32 } }],
  }, ["expand_loop"]);
  const loopText = showDef(u, loop);
  expect(loopText).toContain("(declare (type bend-u32 $0))");
  const stub = def(u, "expand_stub", [{ v: x }], ANY, ref(x));
  stub.anyResult = true;
  C.DUP_STUBS.set(stub.id, "duplicate stub");
  let stubText: string;
  try {
    stubText = showDef(u, stub);
  } finally {
    C.DUP_STUBS.delete(stub.id);
  }
  expect(stubText).toContain("((x t)) *\n  (declare (ignore x))");
  const samples = [plain, inline, kept, loopText, stubText,
    "(defbend $multi () (values bend-u32 bend-nat) (values 3 5))",
    ";; bend: expand_plain /fixture.bend:1, public entry\n(defbend expand-plain ((a0 t)) t ($expand_plain a0))",
  ];
  const macro = [...readLisp(CL_RUNTIME)].find(({ form }) =>
    Array.isArray(form) && form[0] === "cl:defmacro" && form[1] === "defbend");
  if (!macro) throw new Error("missing defbend macro in runtime");
  // SBCL in CL-USER omits inherited CL qualifiers and prints () as NIL.
  const sbclSpelling = (form: Form): Form => typeof form === "string" ? form.replace(/^cl:/, "") :
    Array.isArray(form) ? (form.length ? form.map(sbclSpelling) : "nil") : form;
  const script = CL_RUNTIME.slice(macro.start, macro.end) + `\n
    (let ((*print-pretty* nil) (*print-case* :downcase))
      ${samples.map((sample) => `(write (macroexpand-1 '${printForm([...readLisp(sample)][0]!.form)})) (terpri)`).join("\n")})`;
  const run = Bun.spawnSync([process.env.SBCL || "sbcl", "--script", "/dev/stdin"],
    { stdin: Buffer.from(script), stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  const actual = [...readLisp(run.stdout.toString(), true)].map(({ form }) => form);
  const expected = samples.map((sample) => ["progn",
    ...[...readLisp(expandDefbend(sample), true)].map(({ form }) => sbclSpelling(form)),
  ]);
  expect(actual).toEqual(expected);
});
