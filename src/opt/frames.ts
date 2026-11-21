import { symBare } from "../codegen/naming.ts";
import type { Sx } from "./strictness.ts";
// ---- Lisp Forms: Laid Out and Recognized ----
// What the passes that read and write Lisp forms share: a form on one line (sx_flat) or laid out (sx_show), a test
// on its atoms (sx_has), and the heads whose arguments are all evaluated (sx_call_head).

export function sx_flat(x: Sx): string {
  return typeof x === "string" ? x : `(${x.map(sx_flat).join(" ")})`;
}

export function sx_show(x: Sx, ind: number): string {
  if (typeof x === "string") return x;
  const flat = sx_flat(x);
  if (ind + flat.length <= 112 || x.length === 0) return flat;
  const head = x[0];
  let s = `(${typeof head === "string" ? head : sx_show(head, ind + 1)}`;
  let start = 1;
  if (typeof head === "string" && x.length > 1 && ["let*", "let", "cl:prog", "cl:lambda", "lambda", "cl:return", "cl:push"].includes(head)) {
    s += ` ${sx_show(x[1], ind + head.length + 2)}`;
    start = 2;
  }
  const pad = " ".repeat(ind + 2);
  for (let i = start; i < x.length; i++) s += `\n${pad}${sx_show(x[i], ind + 2)}`;
  return `${s})`;
}

export function sx_has(x: Sx, test: (atom: string) => boolean): boolean {
  return typeof x === "string" ? test(x) : x.some((y) => sx_has(y, test));
}

// The heads whose arguments are all evaluated, each once, whenever the form is.
export function sx_call_head(h: Sx): boolean {
  if (typeof h !== "string") return false;
  if (h === "make-bthunk") return false;
  const s = symBare(h);
  return s.startsWith("$") || s.startsWith("make-") || ["cons", "bforce", "+", "-", "*", "1+", "1-"].includes(h);
}
