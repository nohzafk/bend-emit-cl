import type { HTerm } from "../emit-cl.ts";
import { ty_adt } from "../frontend/terms.ts";

export function host_in(A: HTerm | null, x: string): string {
  const k = ty_adt(A)?.k;
  return k === "Nat"
    ? `(nat-in ${x})`
    : k === "F32"
      ? `(f32-round ${x})`
      : k === "String"
        ? `(str-in ${x})`
        : x;
}

export function host_out(A: HTerm | null, x: string): string {
  const k = ty_adt(A)?.k;
  return k === "String" ? `(bstr->string ${x})` : x;
}
