import { frameLoopForm } from "../codegen/frame-loop-form.ts";
import { sx_parse, type Sx } from "../codegen/lisp-forms.ts";
import { C } from "../context.ts";
import { imageFlat } from "../codegen/naming.ts";
import type { HTerm } from "../emit-cl.ts";
import { ctr_live, tld_of, ty_adt, ty_erased_wnf } from "../frontend/terms.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Arena ----
// With --arena a public function runs in an arena (see Arena in the runtime):
// what the call allocates is dropped whole when it returns, after the result is
// copied to the heap. That is sound only while the call writes no pointer to
// arena memory into an object that outlives it, and returns nothing the copy
// cannot take. arenaBar names what in a type breaks that, or null:
//   - a function: as a parameter it may hold a delayed value, which the call
//     forces and which then keeps a value made in the arena; as a result it is
//     a closure, which is not copied;
//   - an Array parameter is updated in place, so its elements must be numbers;
//   - a type the emitter cannot see through (a type variable) may be either.
// Everything else is data the call only reads. One exception: a concatenation
// keeps its flat string at the first read, and bstr-flatten sees to that.
const ARENA_SCALARS = new Set(["Nat", "U32", "Char", "F32", "Bool", "Cmp"]);
/** What tells this type at these arguments from the same type at others, or null when it cannot be written. */
function arenaKey(A: HTerm | null, depth = 0): string | null {
  const adt = depth > 20 ? null : ty_adt(A);
  if (!adt) return A === null || depth > 20 ? null : termKey(Bend.term_wnf(C.FL.book, A), 0);
  const xs = adt.x.map((x) => arenaKey(x, depth + 1));
  return xs.includes(null) ? null : `${adt.k}<${xs.join(",")}>`;
}
// An argument that is no data type (an index, a quantity) as its term is written: two that are
// written alike are the same. A term with a binder in it is not written.
function termKey(t: unknown, depth: number): string | null {
  if (depth > 40 || typeof t === "function") return null;
  if (t === null || typeof t !== "object") return JSON.stringify(t) ?? null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(t as object)) {
    if (k === "s") continue; // where the term was written
    const s = termKey(v, depth + 1);
    if (s === null) return null;
    parts.push(`${k}:${s}`);
  }
  return `{${parts.join(",")}}`;
}
export function arenaBar(A: HTerm | null, param: boolean, seen = new Set<string>(), depth = 0): string | null {
  if (depth > 20) return "a type too deep to check";
  const adt = ty_adt(A);
  if (!adt) return ty_erased_wnf(A)?.$ === "All" ? "a function" : "a type the emitter cannot see through";
  if (ARENA_SCALARS.has(adt.k) || ["String", "Word", "Word.Nil", "Word.Con"].includes(adt.k)) return null;
  const xs = adt.x.filter((x) => Bend.term_wnf(C.FL.book, x).$ !== "Qua");
  if (adt.k === "List") return arenaBar(xs.at(-1) ?? null, param, seen, depth + 1);
  if (adt.k === "Array") {
    const e = xs.at(-1) ?? null;
    if (!param) return arenaBar(e, param, seen, depth + 1);
    return ARENA_SCALARS.has(ty_adt(e)?.k ?? "") ? null : "an Array whose elements are not numbers";
  }
  const tld = tld_of(adt.k);
  if (tld?.$ !== "ADT") return `the type ${adt.k}`;
  // a type met again at the same arguments is checked where it was met first; one whose arguments
  // cannot be written is checked each time, down to the depth above
  const key = arenaKey(A);
  if (key !== null) {
    if (seen.has(key)) return null;
    seen.add(key);
  }
  for (const c of tld.c) {
    if (adt.r.includes(c.k)) continue;
    for (const [, , T] of ctr_live(c, adt.x)) {
      const why = arenaBar(T, param, seen, depth + 1);
      if (why) return why;
    }
  }
  return null;
}

// A call is found in the body's code: what a string or a character of it spells is no call.
function codeOf(body: string): string {
  const code = body.replace(/#\\.|"(?:[^"\\]|\\.)*"/g, '""');
  // Keep the same declaration decisions: the scans see the expansion's $-headed
  // bindings as well as its calls, but not the macro's list of slots.
  if (code.startsWith("(collect-loop "))
    return code.replace(/^\(collect-loop \([^()]*\)/, '(($head nil) ($last nil) ($r nil))').replace(/\(collect(?=\s)/g, '($cell');
  if (code.startsWith("(buffer-loop "))
    return code.replace(/^\(buffer-loop \([^()]*\)/, '(($fb "") ($fp 0))');
  if (code.startsWith("(frame-loop ")) {
    const text = (f: Sx): string => Array.isArray(f) ? `(${f.map(text).join(" ")})` : f;
    return sx_parse(code).map((f) => text(Array.isArray(f) && f[0] === "frame-loop" ? frameLoopForm(f) : f)).join(" ");
  }
  return code;
}

/** The defs declared inline that the body's text calls, each once, in the order it names them. */
export function inlineCallsIn(body: string): string[] {
  const callees = new Set<string>();
  body = codeOf(body);
  // in an image a call is written with the def's name in its module, and with the package from another module
  for (const m of body.matchAll(/\(((?:[a-z0-9._-]+::)?\$[a-z0-9_$]+)(?=[\s)])/g)) if (C.INLINE_FNS.has(C.IMAGE ? imageFlat(m[1]!) : m[1]!)) callees.add(m[1]!);
  return [...callees];
}

/** The defs the body's text calls that are declared inline only further down: SBCL has to be told that these calls are not inlined. */
export function lateInlineCallsIn(body: string): string[] {
  const callees = new Set<string>();
  body = codeOf(body);
  for (const m of body.matchAll(/\(((?:[a-z0-9._-]+::)?\$[a-z0-9_$]+)(?=[\s)])/g)) {
    const flat = C.IMAGE ? imageFlat(m[1]!) : m[1]!;
    if (C.INLINE_ALL.has(flat) && !C.INLINE_FNS.has(flat)) callees.add(m[1]!);
  }
  return [...callees];
}

export function clSlotDefault(ty: string): string {
  switch (ty) {
    case "bend-nat":
    case "bend-u32":
      return "0";
    case "single-float":
      return "0.0f0";
    case "string":
    case "bend-str":
    case "bend-string-val":
      return '""';
    default:
      return "nil";
  }
}

