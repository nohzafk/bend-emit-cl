// ---- IR: Types ----
// The type of a value as the passes need it: what a List holds, what a pair is made of, which
// data type a record is. Lowering computes it once from the checked Bend type; the printer
// computes the Common Lisp type from it. docs/ir-rfc.md, section 3.2.

export type TypeId = string; // a data type's key in the Bend book

export type Ty =
  | { k: "nat" | "u32" | "f32" | "char" | "bool" | "string" }
  // what a cursor is made of: bstr, the flat string a String's characters are in; idx, a place in one or its end
  | { k: "bstr" | "idx" }
  | { k: "list"; e: Ty }
  | { k: "array"; e: Ty }
  | { k: "pair"; a: Ty; b: Ty; lin: boolean } // lin: A & B, which is Type; else Sigma, which is Data
  | { k: "adt"; id: TypeId; args: Ty[] }
  | { k: "fn"; params: Ty[]; ret: Ty }
  | { k: "any" } // erased, polymorphic, or not computed
  | { k: "values"; of: Ty[] }; // several values at once: what a def returns, a Values gives and a BindValues takes

export const ANY: Ty = { k: "any" };
export const NAT: Ty = { k: "nat" };
export const U32: Ty = { k: "u32" };
export const CHAR: Ty = { k: "char" };
export const BOOL: Ty = { k: "bool" };
export const STRING: Ty = { k: "string" };
export const BSTR: Ty = { k: "bstr" };
export const IDX: Ty = { k: "idx" };

/** The type as the dump prints it: u32, (list u32), (pair nat string), (adt W64), (-> (u32) bool). */
export function tyShow(t: Ty): string {
  switch (t.k) {
    case "list":
    case "array":
      return `(${t.k} ${tyShow(t.e)})`;
    case "pair":
      return `(${t.lin ? "lpair" : "pair"} ${tyShow(t.a)} ${tyShow(t.b)})`;
    case "adt":
      return `(adt ${[t.id, ...t.args.map(tyShow)].join(" ")})`;
    case "fn":
      return `(-> (${t.params.map(tyShow).join(" ")}) ${tyShow(t.ret)})`;
    case "values":
      return `(values${t.of.map((x) => " " + tyShow(x)).join("")})`;
    default:
      return t.k;
  }
}

export function tyEq(a: Ty, b: Ty): boolean {
  return tyShow(a) === tyShow(b);
}

/** The Lisp type of an element of an unboxed array, or null when the element is boxed. */
export function arrayElemCl(e: Ty | null | undefined): "bend-u32" | "single-float" | null {
  if (!e) return null;
  if (e.k === "u32" || e.k === "char") return "bend-u32";
  if (e.k === "f32") return "single-float";
  return null;
}

/** The Lisp type of an Array whose element type is e: the union of its possible representations. */
export function arrayClType(e: Ty | null | undefined): string {
  const unboxed = arrayElemCl(e);
  if (unboxed === "bend-u32") return "(or simple-vector (simple-array (unsigned-byte 32) (*)))";
  if (unboxed === "single-float") return "(or simple-vector (simple-array single-float (*)))";
  if (!e || e.k === "any") return "(or simple-vector (simple-array (unsigned-byte 32) (*)) (simple-array single-float (*)))";
  return "simple-vector";
}

/** A value of type a may stand where one of type b is wanted, as far as both show: any fits anything, at any depth. */
export function tyFits(a: Ty, b: Ty): boolean {
  if (a.k === "any" || b.k === "any") return true;
  // a Char is its code
  const word = (t: Ty): boolean => t.k === "char" || t.k === "u32";
  if (word(a) && word(b)) return true;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "list":
    case "array":
      return tyFits(a.e, (b as typeof a).e);
    case "pair":
      // lin is the pair's grade, which a def that takes the grade as a parameter does not show: no bar to a fit
      return tyFits(a.a, (b as typeof a).a) && tyFits(a.b, (b as typeof a).b);
    case "adt":
      return a.id === (b as typeof a).id && a.args.every((x, i) => tyFits(x, (b as typeof a).args[i] ?? ANY));
    case "fn":
      return true; // a function's parameter and result are there for the types under them, not to be compared
    case "values":
      return a.of.length === (b as typeof a).of.length && a.of.every((x, i) => tyFits(x, (b as typeof a).of[i]!));
    default:
      return true;
  }
}
