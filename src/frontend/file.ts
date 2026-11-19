import { C } from "../context.ts";
import type { Name } from "../emit-cl.ts";
// ---- Compiler State per File ----


// The Lisp parameters of each def, as named in its own body.
export const DEFPARAMS = new Map<Name, string[]>();
export function openAbi(k: Name): boolean {
  return Boolean(C.IFACE_DIR) && (C.EXPORTED === null || C.EXPORTED.has(k));
}
export function thunkFree(k: Name, i: number): boolean {
  return !openAbi(k) && (C.LAZY.get(k)?.[i] ?? false) && (C.THUNKFREE.get(k)?.[i] ?? true);
}
export function markThunked(k: Name | null, i: number, why: () => string): void {
  if (k === null) return;
  const v = C.THUNKED.get(k) ?? [];
  v[i] = true;
  C.THUNKED.set(k, v);
  const w = C.THUNK_WHY.get(k) ?? [];
  w[i] ??= why();
  C.THUNK_WHY.set(k, w);
}

