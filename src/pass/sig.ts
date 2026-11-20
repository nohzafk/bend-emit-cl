// ---- The Signature of a Twin ----
// A twin is a def made from another to take its parameters or give its result in another
// representation. Its signature says which: one representation for each parameter and one for
// the result. A twin's DefId and Lisp name are the def's with the signature's suffix, so two
// requests for one signature are one twin, whichever pass asks and in whatever order.
//
// The suffix is the one the text passes give (src/opt/pairs.ts, src/opt/cursor.ts):
//   $s<i><paths>_<j><paths>...  parameters i, j, ... are taken apart
//   $mv<paths>                  the result is several values
//   $cur<i>_<j>...              parameters i, j, ... are cursors
// <paths>: nothing when the product is taken apart one level; else the paths, joined by x, of
// the deepest components taken apart: f and s of a pair, r<n> for field n of a record.
import type { DefId } from "../ir/node.ts";

/** How a value is passed. val: as it is. prod: its components, each as its own Rep says (kind: "pair" or the
 *  record's constructor). cur: a string as its backing string, an index and an end. */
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

/** How many values a Rep is passed as. */
export function width(r: RetRep): number {
  return r.k === "prod" ? r.parts.reduce((n, p) => n + width(p), 0) : r.k === "cur" ? 3 : 1;
}

function paths(r: Rep): string {
  const out: string[] = [];
  const walk = (x: Rep, path: string): void => {
    if (x.k !== "prod") return;
    if (path && x.parts.every((p) => p.k !== "prod")) out.push(path);
    x.parts.forEach((p, i) => walk(p, path + (x.kind === "pair" ? "fs"[i] : `r${i}`)));
  };
  walk(r, "");
  return out.join("x");
}

// a cursor inside a product is a leaf of that product: only a whole parameter is named as a cursor
const hasProd = (r: RetRep): r is Extract<Rep, { k: "prod" }> => r.k === "prod";

/** The suffix of the twin's name; "" for a signature that changes nothing. */
export function suffix(sig: Sig): string {
  const split = sig.params.flatMap((r, i) => (hasProd(r) ? [`${i}${paths(r)}`] : []));
  const curs = sig.params.flatMap((r, i) => (r.k === "cur" ? [i] : []));
  return (split.length ? `$s${split.join("_")}` : "") + (hasProd(sig.ret) ? `$mv${paths(sig.ret)}` : "") + (curs.length ? `$cur${curs.join("_")}` : "");
}

/** The twin's DefId; the def's own for a signature that changes nothing. */
export const twinId = (def: DefId, sig: Sig): DefId => def + suffix(sig);
