// ---- The Signature of a Twin ----
// A twin is a def made from another to take its parameters or give its result in another
// representation. Its signature says which: one representation for each parameter and one for
// the result. A twin's DefId and Lisp name are the def's with the signature's suffix, and two
// signatures have one suffix only when they are equal: two requests for one signature are one
// twin, whichever pass asks and in whatever order. That holds among the signatures of one def:
// its parameter and result types say which product each `prod` is, and the suffix does not.
//
// The suffix, in the manner of the names the text passes gave (parameters are counted as the
// def has them, not as Lisp slots, so the two do not always agree):
//   $s<i><paths>_<j><paths>...  parameters i, j, ... are taken apart
//   $cur<i>_<j>...              parameters i, j, ... are cursors
//   $mv<paths>                  the result is taken apart: several values
//   $suf<i>                     the result is a suffix of cursor parameter i: its index
//   $rc                         the result is a cursor
// <paths> says how a product is taken apart past its first level, as paths joined by x: f and
// s are a pair's components, r<n> is field n of a record. A path names a product inside that
// is taken apart and has no product taken apart inside it; a path that ends in c names a
// component that is a cursor. Nothing: one level, no cursor.
import type { DefId } from "../ir/node.ts";

/** How a value is passed. val: as it is. prod: its components, each as its own Rep says (kind: "pair" or the
 *  record's constructor, which the value's type gives: it is not in the name). cur: a string as its backing
 *  string, an index and an end. */
export type Rep = { k: "val" } | { k: "prod"; kind: string; parts: Rep[] } | { k: "cur" };
/** How a result is given. suffix: the result is a suffix of the cursor parameter `of`, given as its index. */
export type RetRep = Rep | { k: "suffix"; of: number };
export interface Sig {
  params: Rep[];
  ret: RetRep;
}

export const VAL: Rep = { k: "val" };
export const CUR: Rep = { k: "cur" };
export const prod = (kind: string, ...parts: Rep[]): Rep => ({ k: "prod", kind, parts });

/** The signature that changes nothing, for a def of n parameters. */
export const plain = (n: number): Sig => ({ params: Array.from({ length: n }, () => VAL), ret: VAL });

export function repEq(a: RetRep, b: RetRep): boolean {
  if (a.k !== b.k) return false;
  if (a.k === "suffix") return a.of === (b as typeof a).of;
  if (a.k !== "prod") return true;
  const p = b as typeof a;
  return a.kind === p.kind && a.parts.length === p.parts.length && a.parts.every((x, i) => repEq(x, p.parts[i]!));
}
export const sigEq = (a: Sig, b: Sig): boolean => a.params.length === b.params.length && a.params.every((r, i) => repEq(r, b.params[i]!)) && repEq(a.ret, b.ret);

/** How many values a Rep is passed as. */
export function width(r: RetRep): number {
  return r.k === "prod" ? r.parts.reduce((n, p) => n + width(p), 0) : r.k === "cur" ? 3 : 1;
}

function paths(r: Extract<Rep, { k: "prod" }>): string {
  const out: string[] = [];
  const walk = (x: Rep, path: string): void => {
    if (x.k === "cur") out.push(path + "c");
    if (x.k !== "prod") return;
    if (path && x.parts.every((p) => p.k !== "prod")) out.push(path);
    x.parts.forEach((p, i) => walk(p, path + (x.kind === "pair" ? "fs"[i] : `r${i}`)));
  };
  walk(r, "");
  return out.join("x");
}

/** The suffix of the twin's name; "" for a signature that changes nothing. */
export function suffix(sig: Sig): string {
  const split = sig.params.flatMap((r, i) => (r.k === "prod" ? [`${i}${paths(r)}`] : []));
  const curs = sig.params.flatMap((r, i) => (r.k === "cur" ? [i] : []));
  const ret = sig.ret.k === "prod" ? `$mv${paths(sig.ret)}` : sig.ret.k === "suffix" ? `$suf${sig.ret.of}` : sig.ret.k === "cur" ? "$rc" : "";
  return (split.length ? `$s${split.join("_")}` : "") + (curs.length ? `$cur${curs.join("_")}` : "") + ret;
}

/** The twin's DefId; the def's own for a signature that changes nothing. */
export const twinId = (def: DefId, sig: Sig): DefId => def + suffix(sig);
