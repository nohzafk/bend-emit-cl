import { C } from "../context.ts";
import type { Name } from "../emit-cl.ts";
import { fun_of, intr_of, op_name, term_any, ty_adt } from "../frontend/terms.ts";

// An F32 operation: one of the primitives on F32 (CL_OPERATIONS f32_*).
function f32Prim(k: Name): boolean {
  return Boolean(intr_of(k)) && op_name(k).startsWith("f32_");
}

// The defs among ks that can reach F32 work, through the calls and function
// values in their bodies: a def that does an F32 operation or calls a def that
// can reach one. Found by the least fixpoint over the call graph.
export function f32Work(ks: Name[]): Set<Name> {
  const own = new Set(ks);
  const work = new Set<Name>();
  const callers = new Map<Name, Name[]>();
  for (const k of ks) {
    let direct = false;
    term_any(fun_of(k).h!, (s) => {
      if (s.$ !== "Ref") return false;
      if (f32Prim(s.k)) direct = true;
      else if (intr_of(s.k)) return false;
      else if (own.has(s.k)) {
        const cs = callers.get(s.k) ?? [];
        cs.push(k);
        callers.set(s.k, cs);
      }
      return false;
    });
    if (direct) work.add(k);
  }
  const todo = [...work];
  while (todo.length > 0) {
    for (const c of callers.get(todo.pop()!) ?? []) {
      if (!work.has(c)) {
        work.add(c);
        todo.push(c);
      }
    }
  }
  return work;
}

// body, run with the float traps masked when the public function k can reach
// F32 work or takes an F32 from the host (f32-round of a double past the
// largest F32 overflows).
export function f32Entry(k: Name, body: string): string {
  const takes = fun_of(k).live.some(([, , A]) => ty_adt(A)?.k === "F32");
  return C.UNIT.defs.get(k)?.f32Work || takes ? `(ieee-floats\n    ${body})` : body;
}
