import { TUPLE, clSlotSym, ctorName, isBuiltinCtr, typeName } from "../codegen/naming.ts";
import type { PairPart, PairParts, ProdKind } from "../codegen/naming.ts";
import { C } from "../context.ts";
import type { HTerm, Name } from "../emit-cl.ts";
import { ctr_doms, ctr_live, tld_of, ty_adt, ty_erased_wnf } from "../frontend/terms.ts";
import { clTypeOf, ty_data } from "./emit.ts";
import { CL_OPTIMIZED, RUNTIME_BUILTINS, WORDS } from "./intrinsics.ts";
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
function arenaKey(A: HTerm | null, depth = 0): string {
  const adt = depth > 20 ? null : ty_adt(A);
  return adt ? `${adt.k}<${adt.x.map((x) => arenaKey(x, depth + 1)).join(",")}>` : "?";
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
  const key = arenaKey(A);
  if (seen.has(key)) return null;
  seen.add(key);
  for (const c of tld.c) {
    if (adt.r.includes(c.k)) continue;
    for (const [, , T] of ctr_live(c, adt.x)) {
      const why = arenaBar(T, param, seen, depth + 1);
      if (why) return why;
    }
  }
  return null;
}

// The kind of a record type the Pair Values Pass takes apart: an `is Data` type
// with one constructor, emitted as a struct with at least one field. A Data record
// is never written into and has no identity, so its fields kept in values are the
// record. An `is Type` record stays whole: the Cell Reuse Pass fills it in place.
function recordKind(A: HTerm | null, k: Name): ProdKind | null {
  if (!ty_data(A)) return null;
  const hit = C.RECORD_KINDS.get(k);
  if (hit !== undefined) return hit;
  let out: ProdKind | null = null;
  const tld = tld_of(k);
  if (tld?.$ === "ADT" && tld.c.length === 1 && !CL_OPTIMIZED[k] && !WORDS[k] && !RUNTIME_BUILTINS.has(k)) {
    const ck = tld.c[0].k;
    const ctr = C.FL.book.ctrs[ck];
    const flds = ctr && !isBuiltinCtr(ck) ? ctr_live(ctr) : [];
    if (flds.length > 0) {
      try {
        // the names cl_expr makes it with and cl_match reads it with
        out = {
          type: typeName(k),
          make: ctorName(ck, (s) => `make-${s}`),
          acc: flds.map(([, f]) => ctorName(ck, (s) => `${s}-${clSlotSym(f)}`)),
          leaf: flds.map(([, f]) => clSlotSym(f)),
          code: flds.map((_, i) => `r${i}`),
        };
      } catch {
        // a type of another package that does not emit it: never made here
      }
    }
  }
  C.RECORD_KINDS.set(k, out);
  return out;
}

// The components of a product type, all of its fields live: for a pair, the
// types of Tuple's fields filled with the pair type's arguments; for a record,
// the types of its constructor's fields. A snd type that depends on fst is
// stuck there and is no ADT, so it stays t. A component's Lisp type is one the
// emitter declares without emitting a definition for it, else t. A component
// that is a product has its components too, to a depth of PAIR_PART_DEPTH.
const PAIR_PART_TYPES = new Set(["bend-u32", "bend-nat", "single-float", "boolean", "simple-vector", "list", "tuple"]);
const PAIR_PART_DEPTH = 8;
export function pairParts(A: HTerm | null, depth = 1): PairParts {
  const adt = ty_adt(A);
  const tld = adt ? tld_of(adt.k) : undefined;
  const ctr = tld?.$ === "ADT" && tld.c.length === 1 ? C.FL.book.ctrs[tld.c[0].k] : undefined;
  if (!adt || !ctr) return null;
  const k = adt.k === "Sigma" ? TUPLE : recordKind(A, adt.k);
  if (!k) return null;
  const doms = ctr_doms(ctr, adt.x);
  if (doms.length !== k.acc.length) return null;
  const part = (T: HTerm): PairPart => {
    const t = clTypeOf(T, false);
    return { t: PAIR_PART_TYPES.has(t) ? t : "t", sub: depth < PAIR_PART_DEPTH ? pairParts(T, depth + 1) : null };
  };
  return { k, parts: doms.map(part) };
}

export function inlineCallsIn(body: string): { cost: number; callees: string[] } {
  let cost = 0;
  const seen = new Set<string>();
  const callees: string[] = [];
  for (const m of body.matchAll(/\((\$[a-z0-9_]+)(?=[\s)])/g)) {
    const c = C.INLINE_COST.get(m[1]);
    if (c !== undefined) {
      cost += c;
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        callees.push(m[1]);
      }
    }
  }
  return { cost, callees };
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

