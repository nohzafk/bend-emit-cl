// ---- Argument Demand and Field Access in Lisp Forms ----
// To check whether a primitive reads argument i on every path, inspect its Lisp form
// over placeholders $0, $1, ... . Match lowering uses a separate check to decide
// where to bind each constructor field.
import { formOf } from "../codegen/form.ts";
import { C } from "../context.ts";
import type { Node } from "../ir/node.ts";
import { cheapSx } from "../lower/emit.ts";
import { CL_OPTIMIZED, P } from "../codegen/templates.ts";
import { bare } from "../lower/to-values.ts";
import { sx_parse, type Sx } from "../codegen/lisp-forms.ts";
import { sx_strict } from "./form-strictness.ts";
import type { StrictOps } from "./strict.ts";

type Op = Extract<Node, { $: "Prim" | "Make" }>;
const BIG = 1 << 20;
const ALONE = new Map<string, Sx>();
function alone(n: Op): Sx {
  const key = n.$ === "Prim" ? `p ${n.op} ${n.elem ?? ""} ${n.args.length}` : `m ${n.ctor} ${n.args.length}`;
  let hit = ALONE.get(key);
  if (!hit) {
    const form = formOf({ ...n, args: n.args.map((_, i): Node => ({ $: "Var", v: { id: -1 - i, hint: `$${i}`, ty: { k: "any" } }, ty: { k: "any" } })) });
    ALONE.set(key, (hit = form));
  }
  return hit;
}

// A template of the printer's tables is cheap and total; none is.
const TEMPLATES = new Map<string, boolean>();
function template(t: string | undefined): boolean {
  if (t === undefined) return true;
  let ok = TEMPLATES.get(t);
  if (ok === undefined) TEMPLATES.set(t, (ok = sx_parse(t).every((f) => cheapSx(f, { n: BIG }))));
  return ok;
}
const native = (c: string) => CL_OPTIMIZED[C.FL.book.ctrs[c]!.f]?.[c];

export const STRICT_OPS: StrictOps = {
  bare,
  shape: (n) => (n.op === P.and || n.op === P.or ? "and" : n.op === P.if ? "pick" : null),
  // F32.read is no form of the tables: the lowering writes a call that reads the whole string
  reads: (n, i) => (n.$ === "Prim" && n.op === "f32_read") || sx_strict(alone(n), `$${i}`),
  // a struct field is read with its accessor
  field: (c, at) => template(native(c)?.elim?.[at]),
};
