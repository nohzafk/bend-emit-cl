// ---- What the Strictness Pass Asks of the Printer's Tables ----
// An operation or a constructor alone is its Lisp form over the variables $0, $1, ...: whether
// the form always evaluates $i, and whether it is cheap and total (lower/emit.ts, cheapSx) and
// how many forms it is. The answers depend on the operation, its element type and how many
// arguments it has, so they are kept by those.
import { formOf } from "../codegen/form.ts";
import { externFn } from "../codegen/naming.ts";
import { C } from "../context.ts";
import type { Node } from "../ir/node.ts";
import { cheapSx } from "../lower/emit.ts";
import { CL_OPTIMIZED } from "../lower/intrinsics.ts";
import { P, bare } from "../lower/to-values.ts";
import { sx_parse, sx_strict } from "../opt/strictness.ts";
import type { Sx } from "../opt/strictness.ts";
import type { StrictOps } from "./strict.ts";

type Op = Extract<Node, { $: "Prim" | "Make" }>;
const BIG = 1 << 20;
const ALONE = new Map<string, { form: Sx; steps: number | string }>();
function alone(n: Op): { form: Sx; steps: number | string } {
  const key = n.$ === "Prim" ? `p ${n.op} ${n.elem ?? ""} ${n.args.length}` : `m ${n.ctor} ${n.args.length}`;
  let hit = ALONE.get(key);
  if (!hit) {
    const form = formOf({ ...n, args: n.args.map((_, i): Node => ({ $: "Var", v: { id: -1 - i, hint: `$${i}`, ty: { k: "any" } }, ty: { k: "any" } })) });
    const b: { n: number; why?: string } = { n: BIG };
    const ok = cheapSx(form, b);
    // the form's own forms: not the arguments, which are counted where they are
    ALONE.set(key, (hit = { form, steps: ok ? Math.max(1, BIG - b.n - n.args.length) : (b.why ?? "it is not cheap and total") }));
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
  shape: (n) => (n.op === P.and || n.op === P.or ? "and" : n.op === P.if ? "pick" : n.op === P.eager ? "delay" : null),
  // F32.read is no form of the tables: the lowering writes a call that reads the whole string
  reads: (n, i) => (n.$ === "Prim" && n.op === "f32_read") || sx_strict(alone(n).form, `$${i}`),
  steps: (n) => (n.$ === "Prim" && n.op === "f32_read" ? "it reads a number out of a string" : alone(n).steps),
  extern: (d) => externFn(d)?.lazy ?? null,
  // a struct's test is its predicate, a field its accessor
  test: (c) => template(native(c)?.cond),
  field: (c, at) => template(native(c)?.elim?.[at]),
};
