import { afterEach, beforeEach, expect, test } from "bun:test";
import "../src/emit-cl.ts"; // Initialize the emitter before importing its codegen modules.
import { showDef } from "../src/codegen/print-def.ts";
import { showFrameLoop } from "../src/codegen/print-frames.ts";
import { sx_parse } from "../src/opt/strictness.ts";
import { C } from "../src/context.ts";
import { fresh, ref, unitNew } from "../src/ir/node.ts";
import type { Def, Node, Param, Unit } from "../src/ir/node.ts";
import { NAT, U32 } from "../src/ir/types.ts";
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
    const d = def(u, "build$r", [{ v: cell, mode: "strict" }, { v: x, mode: "strict" }], record, ref(cell));
    expect(showDef(d).split("\n")[0]).toBe("(declaim (ftype (function (record bend-u32) (values record &optional)) $build$r))");
  } finally {
    C.UNIT = previousUnit;
  }
});

test("prints a plain def", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const d = def(u, "print_plain", [{ v: x, mode: "strict" }], U32, ref(x));
  expect(showDef(d)).toBe(`(declaim (ftype (function (bend-u32) (values bend-u32 &optional)) $print_plain))
(defun $print_plain (_x_0)
  _x_0)
`);
});

test("prints t for a lazy parameter", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const d = def(u, "print_lazy", [{ v: x, mode: "lazy" }], U32, { $: "Lit", value: 42, ty: U32 });
  expect(showDef(d)).toBe(`(declaim (ftype (function (t) (values bend-u32 &optional)) $print_lazy))
(defun $print_lazy (_x_0)
  (declare (ignorable _x_0))
  42)
`);
});

test("prints each result type of a multiple-value def", () => {
  const u = unitNew();
  const ret: Ty = { k: "values", of: [U32, NAT] };
  const d = def(u, "print_values", [], ret, { $: "Values", vals: [{ $: "Lit", value: 3, ty: U32 }, { $: "Lit", value: 5, ty: NAT }], ty: ret });
  expect(showDef(d)).toBe(`(declaim (ftype (function () (values bend-u32 bend-nat &optional)) $print_values))
(defun $print_values ()
  (values 3 5))
`);
});

test("prints a single-arm loop with slot parameters and its ftype", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const a = fresh(u, "_x_0", U32);
  const d = def(u, "print_loop", [{ v: x, mode: "strict" }], U32,
    { $: "Loop", arms: [{ params: [{ v: a, mode: "strict" }], body: ref(a) }], entry: 0, inits: [ref(x)], ty: U32 }, ["print_loop"]);
  expect(showDef(d)).toBe(`(declaim (ftype (function (bend-u32) (values bend-u32 &optional)) $print_loop))
(defun $print_loop ($0)
  (cl:prog ()
   :loop
    (let* ((_x_0 $0))
        (cl:return _x_0))))
`);
});

test("declares non-t parameter types immediately after a single-arm loop's defun", () => {
  const u = unitNew();
  const [x, a] = [fresh(u, "x", U32), fresh(u, "a", U32)];
  const [y, b] = [fresh(u, "y", NAT), fresh(u, "b", NAT)];
  const d = def(u, "print_typed_loop", [{ v: x, mode: "strict" }, { v: y, mode: "lazy" }], U32, {
    $: "Loop", entry: 0, ty: U32,
    inits: [ref(x), { $: "Pass", v: y, ty: NAT }],
    arms: [{ params: [{ v: a, mode: "strict" }, { v: b, mode: "lazy" }], body: { $: "Jump", to: 0, args: [ref(a), { $: "Pass", v: b, ty: NAT }], ty: U32 } }],
  }, ["print_typed_loop"]);
  expect(showDef(d).split("\n").slice(0, 3)).toEqual([
    "(declaim (ftype (function (bend-u32 t) (values bend-u32 &optional)) $print_typed_loop))",
    "(defun $print_typed_loop ($0 $1)",
    "  (declare (type bend-u32 $0))",
  ]);
});

test("keeps a plain def's ignorable parameters under slot names in a frame loop", () => {
  const u = unitNew();
  const [x, y, a, b, r] = ["x", "y", "a", "b", "$r"].map((hint) => fresh(u, hint, U32));
  const d = def(u, "print_frame_loop", [{ v: x!, mode: "strict" }, { v: y!, mode: "strict" }], U32, {
    $: "Loop", entry: 0, ty: U32, inits: [ref(x!), ref(y!)],
    frames: { r: r!, sites: [{ saved: [a!], hole: ref(a!) }] },
    arms: [{ params: [{ v: a!, mode: "strict" }, { v: b!, mode: "strict" }], body: {
      $: "Jump", to: 0, frame: 0, args: [1, 2].map((value): Node => ({ $: "Lit", value, ty: U32 })), ty: U32,
    } }],
  });
  const text = showDef(d);
  expect(text.split("\n").slice(1, 4)).toEqual([
    "(defun $print_frame_loop ($0 $1)",
    "  (declare (type bend-u32 $0) (type bend-u32 $1))",
    "  (declare (ignorable $1))",
  ]);
  expect(text).toContain("(cl:push a $k)");
});

test("prints a loop shared by several defs: its ftype, and each arm's reads of the slots typed", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const a = fresh(u, "_x_0", U32);
  const b = fresh(u, "_y_0", U32);
  const arms = [
    { params: [{ v: a, mode: "strict" }], body: { $: "Jump", to: 1, args: [ref(a)], ty: U32 } },
    { params: [{ v: b, mode: "strict" }], body: ref(b) },
  ] satisfies Extract<Node, { $: "Loop" }>["arms"];
  const d = def(u, "print_mutual", [{ v: x, mode: "strict" }], U32,
    { $: "Loop", arms, entry: 0, inits: [ref(x)], ty: U32 }, ["print_mutual", "print_other"]);
  expect(showDef(d)).toBe(`(declaim (ftype (function (bend-u32) (values bend-u32 &optional)) $print_mutual))
(defun $print_mutual ($0)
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

test("prints an ends frame as a round and only falls through for a value frame", () => {
  const u = unitNew();
  const [n, v, r] = [fresh(u, "n", U32), fresh(u, "v", U32), fresh(u, "$r", U32)];
  const zero: Node = { $: "Lit", value: 0, ty: U32 };
  const jump: Extract<Node, { $: "Jump" }> = { $: "Jump", to: 0, args: [ref(n)], ty: U32 };
  const choose = (on: Node, ifZero: Node, other: Node): Node => ({
    $: "Match", on, arms: [{ pat: { k: "lit", value: 0 }, body: ifZero }, { pat: { k: "default" }, body: other }], ty: U32,
  });
  const hole: Node = { $: "Let", v, val: ref(r), body: choose(ref(v), jump, ref(v)), ty: U32 };
  const site = { ends: true as const, saved: [n], hole };
  const arm = { params: [{ v: n, mode: "strict" as const }], body: { ...jump, frame: 0 } };
  const loop: Extract<Node, { $: "Loop" }> = {
    $: "Loop", arms: [arm], entry: 0, inits: [zero], ty: U32, frames: { r, sites: [site] },
  };
  const [prog] = sx_parse(showFrameLoop(loop));
  if (!Array.isArray(prog)) throw new Error("expected a cl:prog form");
  const label = prog.indexOf(":unwind");
  expect(label).toBeGreaterThan(0);
  const unwind = JSON.stringify(prog.slice(label + 1));
  expect(unwind).toContain(JSON.stringify(["cl:progn", ["cl:setq", "$r", "v"], ["cl:go", ":unwind"]]));
  expect(unwind).toContain(JSON.stringify(["cl:progn", ["cl:psetq", "$0", "n"], ["cl:go", ":loop"]]));
  expect(prog.at(-1)).not.toEqual(["cl:go", ":unwind"]);

  const mixed: typeof loop = {
    ...loop, arms: [{ ...arm, body: choose(ref(n), { ...jump, frame: 1 }, arm.body) }],
    frames: { r, sites: [site, { saved: [], hole: ref(r) }] },
  };
  expect(sx_parse(showFrameLoop(mixed))[0]?.slice(-1)).toEqual([["cl:go", ":unwind"]]);
});
