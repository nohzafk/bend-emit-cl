import { afterEach, beforeEach, expect, test } from "bun:test";
import "../src/emit-cl.ts"; // Initialize the emitter before importing its codegen modules.
import { showDef } from "../src/codegen/print-def.ts";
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
  const d: Def = { id, module: "", params, ret, body, loop, inline: "no", open: false, origin: { def: id, file: "", line: 0, variant: null } };
  u.defs.set(id, d);
  return d;
}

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

test("prints a loop shared by several defs without an ftype", () => {
  const u = unitNew();
  const x = fresh(u, "_x_0", U32);
  const a = fresh(u, "_x_0", U32);
  const b = fresh(u, "_y_0", U32);
  const arms = [
    { params: [{ v: a, mode: "strict" }], body: ref(a) },
    { params: [{ v: b, mode: "strict" }], body: ref(b) },
  ] satisfies Extract<Node, { $: "Loop" }>["arms"];
  const d = def(u, "print_mutual", [{ v: x, mode: "strict" }], U32,
    { $: "Loop", arms, entry: 0, inits: [ref(x)], ty: U32 }, ["print_mutual", "print_other"]);
  expect(showDef(d)).toBe(`(defun $print_mutual ($0)
  (let (($pc 0))
    (cl:prog ()
     :loop
      (cl:ecase $pc
      (0
       (let* ((_x_0 $0))
        (cl:return _x_0)))
      (1
       (let* ((_y_0 $0))
        (cl:return _y_0)))))))
`);
});
