import { C } from "../context.ts";
import type { Name } from "../emit-cl.ts";
// ---- Compiler State per File ----


// The Lisp parameters of each def, as named in its own body.
export const DEFPARAMS = new Map<Name, string[]>();
export function thunkFree(k: Name, i: number): boolean {
  return (C.LAZY.get(k)?.[i] ?? false) && (C.THUNKFREE.get(k)?.[i] ?? true);
}
export function markThunked(k: Name, i: number, why: () => string): void {
  const w = C.THUNK_WHY.get(k) ?? [];
  w[i] ??= why();
  C.THUNK_WHY.set(k, w);
}

