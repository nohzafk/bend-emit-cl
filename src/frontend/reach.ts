import { isExtern } from "../codegen/naming.ts";
import { C } from "../context.ts";
import { CLO_APPLY, die, memo } from "../emit-cl.ts";
import type { Name } from "../emit-cl.ts";
import { fun_of, fun_runs, intr_of, op_name, term_any, term_spine, tld_of } from "./terms.ts";
import { CL_OPTIMIZED, OWNED, WORDS } from "../lower/intrinsics.ts";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
// ---- Reachability & Tail-Loop Analysis ----

export function loop_of(k: Name): Name[] {
  const stack: Name[] = [];
  const visit = (d: Name): number => {
    const id = stack.push(d) - 1;
    let low = id;
    let self = false;
    if (fun_runs(tld_of(d))) {
      term_any(fun_of(d).h!, (s, tail) => {
        const cal = tail ? term_spine(s).k : null;
        if (cal !== null && cal !== CLO_APPLY) {
          const at = stack.indexOf(cal);
          self ||= cal === d;
          low = Math.min(
            low,
            at >= 0 ? at : C.FL.loops.has(cal) ? low : visit(cal),
          );
        }
        return false;
      });
    }
    if (low === id) {
      const all = stack.splice(id);
      all.forEach((fn) =>
        C.FL.loops.set(fn, all.length > 1 || self ? all : []),
      );
    }
    return low;
  };
  return memo(C.FL.loops, k, () => (visit(k), C.FL.loops.get(k)!));
}

export function file_book(roots: Name[]): void {
  for (const k of OWNED) {
    if (tld_of(k) && !tld_of(k).b) {
      die(
        `${Bend.name_key(k)} is a name the compiler encodes itself: name yours apart`,
      );
    }
  }
  roots.forEach((r) => C.FL.srcs.add(r));
  for (const d of C.FL.srcs) {
    const tld = tld_of(d);
    if (!fun_runs(tld)) continue;
    term_any(fun_of(d).h!, (s) => {
      if (s.$ === "Ref") {
        if (op_name(s.k) === "f32_read") {
          C.FL.usedCtrs.add("None");
          C.FL.usedCtrs.add("Some");
        }
        // a def of an imported module that has its own package is called there, not emitted here
        if (!intr_of(s.k) && !isExtern(s.k, "def")) {
          C.FL.srcs.add(s.k);
        }
      }
      if (s.$ === "Ctr") {
        const ctr = C.FL.book.ctrs[s.k];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f]) {
          C.FL.usedCtrs.add(s.k);
        }
      }
      if (s.$ === "Mat" && s.k) {
        const ctr = C.FL.book.ctrs[s.k];
        if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f]) {
          C.FL.usedCtrs.add(s.k);
        }
      }
      return false;
    });
  }
}

