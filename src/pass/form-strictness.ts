import { frameLoopForm } from "../codegen/frame-loop-form.ts";
import type { Sx } from "../codegen/lisp-forms.ts";

// Whether evaluating a Lisp form always reads the parameter.
export function sx_strict(f: Sx, p: string): boolean {
  if (typeof f === "string") return f === p;
  if (f.length === 0) return false;
  const [h, ...xs] = f;
  const any = (ys: Sx[]) => ys.some((y) => sx_strict(y, p));
  if (typeof h !== "string") return any(f);
  switch (h) {
    case "frame-loop":
      return sx_strict(frameLoopForm(f), p);
    case "lambda":
    case "quote":
    case "function":
    case "declare":
    case "cl:go":
      return false;
    case "and":
    case "or":
      return xs.length > 0 && sx_strict(xs[0], p);
    case "if":
      return sx_strict(xs[0], p) || (sx_strict(xs[1], p) && sx_strict(xs[2] ?? "nil", p));
    case "cond": {
      const go = (i: number): boolean => {
        if (i >= xs.length) return false;
        const cl = xs[i] as Sx[];
        const [c, ...body] = cl;
        const last = i === xs.length - 1;
        if (last && c === "t") return any(body);
        return sx_strict(c, p) || (any(body) && go(i + 1));
      };
      return go(0);
    }
    case "let":
    case "let*": {
      const binds = (xs[0] as Sx[]) ?? [];
      return binds.some((b) => Array.isArray(b) && b.length > 1 && sx_strict(b[1], p)) || any(xs.slice(1));
    }
    case "cl:prog":
    case "tail-loop":
    case "collect-loop":
    case "buffer-loop":
      return any(xs.slice(1));
    case "the":
      return sx_strict(xs[1], p);
    default:
      return any(xs);
  }
}
