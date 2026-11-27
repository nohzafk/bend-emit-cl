import { C } from "../context.ts";
import type { Name } from "../emit-support.ts";
import { fun_of } from "../frontend/terms.ts";
import { arenaBar } from "../lower/arena.ts";
import { clTypeOf } from "../lower/emit.ts";
import { f32Entry } from "./f32-entry.ts";
import { host_in, host_out } from "./host-conversions.ts";
import { CL_LOCKED_SYMBOLS } from "./locked-symbols.ts";
import { clExactSym, clPublicSym, fnSym } from "./naming.ts";

export function entryForms(rootOuts: Name[], funSyms: Set<string>, registerFun: (s: string) => void) {
  // Emit public wrapper functions for root-module defs (no ":" namespace)
  const pubLines: string[] = [];
  const pubName: Record<Name, string> = {};
  const pubDef = new Map<string, Name>();
  for (const k of rootOuts) {
    const { live, ret } = fun_of(k);
    const ps = live.map((_, i) => `a${i}`);
    const pubParamTypes = live.map(([, , A]) => clTypeOf(A, true));
    const pubRetType = clTypeOf(ret, true);
    const ins = live.map(([, , A], i) => host_in(A, ps[i]));
    const internal = fnSym(k);
    const bare = k.slice(k.indexOf(":") + 1); // the def's name in its module
    const call = ins.length === 0 ? `(${internal})` : `(${internal} ${ins.join(" ")})`;
    let body = host_out(ret, call);
    if (C.ARENA) {
      let why: string | null = null;
      for (const [, n, A] of live) {
        const w: string | null = why ? null : arenaBar(A, true);
        if (w) why = `parameter ${n} holds ${w}`;
      }
      if (!why) {
        const w = arenaBar(ret, false);
        if (w) why = `the result holds ${w}`;
      }
      C.ARENA_REPORT.push([k, why]);
      if (!why) {
        // The arguments are checked and converted before the arena is entered: a
        // call that ends in an error there costs no arena. arena-call hands back
        // strings flat, so the arena's arm needs no host_out.
        const xs = ins.map((e, i) => (e === ps[i] ? e : `x${i}`));
        const binds = ins.flatMap((e, i) => (e === ps[i] ? [] : [`(x${i} ${e})`]));
        const inner = `(${[internal, ...xs].join(" ")})`;
        const arms = [
          "(if (arena-idle-p)",
          `      (flet ((run () ${inner}))`,
          "        (declare (dynamic-extent #'run))",
          "        (arena-call #'run))",
          `      ${host_out(ret, inner)})`,
        ].join("\n");
        body = binds.length ? `(let (${binds.join(" ")})\n    ${arms})` : arms;
      }
    }
    body = f32Entry(k, body);

    const taken = (s: string) => funSyms.has(s) || CL_LOCKED_SYMBOLS.has(s);
    // Avoid shadowing CL symbols or clobbering runtime/struct functions:
    // try kebab, exact, raw Bend name, then bend-prefixed variants.
    const baseCands = [clPublicSym(bare), clExactSym(bare), bare.toLowerCase()];
    const cands = [...baseCands, ...baseCands.map((s) => `bend-${s}`)];
    let kebab = cands.find((s) => !taken(s));
    if (!kebab) {
      const stem = `bend-${clPublicSym(bare)}`;
      for (let i = 2; !kebab; i++) {
        const cand = `${stem}-${i}`;
        if (!taken(cand)) kebab = cand;
      }
    }
    const exact = taken(clExactSym(bare)) ? kebab : clExactSym(bare);
    pubName[k] = kebab;
    pubDef.set(kebab, k).set(exact, k);
    const ftypeSpec = `(function (${pubParamTypes.join(" ")}) (values ${pubRetType} &optional))`;
    pubLines.push(
      `(declaim (ftype ${ftypeSpec} ${kebab}))`,
      `(defun ${kebab} (${ps.join(" ")})\n  ${body})\n`,
    );
    registerFun(kebab);
    if (exact !== kebab) {
      pubLines.push(
        `(declaim (ftype ${ftypeSpec} ${exact}))`,
        `(defun ${exact} (${ps.join(" ")})\n  (${kebab} ${ps.join(" ")}))\n`,
      );
      registerFun(exact);
    }
  }
  return { pubLines, pubName, pubDef };
}
