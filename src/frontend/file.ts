import type { Name } from "../emit-cl.ts";
// ---- Compiler State per File ----

// The Lisp parameters of each def, as named in its own body.
export const DEFPARAMS = new Map<Name, string[]>();
