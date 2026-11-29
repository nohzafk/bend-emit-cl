import { loopSlots } from "./loop-slots.ts";
import { C } from "../context.ts";
import { callTargets, readsVar, ref } from "../ir/node.ts";
import type { Def, Node, Unit } from "../ir/node.ts";
import { clQuoteString, identSet } from "../lower/emit.ts";
import { defClTypes } from "../lower/heads.ts";
import { LIMITS } from "../pass/inline.ts";
import { fnSym, hugeDecl, name_id } from "./naming.ts";
import { showBufferLoop, showCellLoop, showFrameLoop } from "./print-frames.ts";
import { layoutDef } from "./print-layout.ts";
import { show, showLoop } from "./print.ts";

/** The shared writer for compiled defs and public entries. */
export function showDefbend(name: string, params: string[], types: string[], result: string, ...body: string[]): string {
  return layoutDef(`(defbend ${name} (${params.map((p, i) => `(${p} ${types[i]})`).join(" ")}) ${result} ${body.join(" ")})`);
}

/** Bar later inline defs, and earlier ones when the caller is over budget. */
export function barredCallsIn(body: Node, over: boolean): string[] {
  return [...new Set(callTargets(body))]
    .filter((k) => {
      const flat = name_id("$", k);
      return C.INLINE_FNS.has(flat) ? over : C.INLINE_ALL.has(flat);
    })
    .map(fnSym);
}

/** The Lisp text of a machine-phase def, including its declarations. */
export function showDef(u: Unit, d: Def): string {
  const fname = fnSym(d.id);
  const { params: paramTypes, results } = defClTypes(d);
  const result = d.anyResult ? "*" : results.length === 1 ? results[0]! : `(values${results.map((ty) => " " + ty).join("")})`;

  const stub = C.DUP_STUBS.get(d.id);
  if (stub !== undefined) {
    const params = d.params.map((p) => show(ref(p.v)));
    const ig = params.length > 0 ? `(declare (ignore ${params.join(" ")}))` : "";
    return showDefbend(fname, params, paramTypes, result, ig, `(error ${clQuoteString("bend: " + stub)})`);
  }

  const node = d.body;
  if (node === null) throw new Error(`bend-emit-cl: no body for ${d.id}`);
  const loop = node.$ === "Loop" ? node : null;
  const slots = loop && loopSlots(loop);
  const body = loop && slots ? (loop.buffer ? showBufferLoop(loop, slots) : loop.cells ? showCellLoop(loop, slots) : loop.frames ? showFrameLoop(loop, slots) : showLoop(loop, slots)) : show(node);
  const over = (u.inline.exp.get(d.id) ?? 0) > LIMITS.caller;
  const barred = barredCallsIn(node, over);
  const noInlineDecl = barred.length > 0 ? `(declare (notinline ${barred.join(" ")}))` : "";
  // the kept defs every round of this loop calls, expanded here and in the inline defs it calls
  const takes = over ? [] : (u.inline.takes.get(d.id) ?? []).map((k) => fnSym(k));
  const takesDecl = takes.length > 0 ? `(declare (inline ${takes.join(" ")}))` : "";
  const kept = u.inline.kept.has(d.id) && stub === undefined;

  const params = d.params.map((p, i) => (slots ? slots.names[i]! : show(ref(p.v))));

  // The value-phase loop group identifies defs lowered directly to loops.
  const plain = !loop || d.loop.length === 0;
  // defbend declares every parameter's type; the arms of a loop of several share its slots, each at its own type
  const opts = [...(u.inline.inline.has(d.id) || kept ? [":inline"] : []), ...(kept ? [":kept"] : []), ...(loop && loop.arms.length > 1 ? [":shared-slots"] : [])];
  const name = opts.length > 0 ? `(${fname} ${opts.join(" ")})` : fname;
  const optDecl = plain && (over || (u.inline.size.get(d.id) ?? 0) > LIMITS.huge) ? hugeDecl() : "";
  let unused: string[] = [];
  if (loop && (plain || slots?.named)) {
    const arm = loop.arms[loop.entry]!;
    unused = params.filter((_, i) => {
      const v = arm.params[i]!.v;
      return !readsVar(arm.body, v) && !loop.frames?.sites.some((site) => site.saved.includes(v) || (slots?.named && readsVar(site.hole, v)));
    });
  } else if (!loop) {
    const used = identSet(body);
    unused = params.filter((p) => !used.has(p));
  }
  const ig = unused.length > 0 ? `(declare (ignorable ${unused.join(" ")}))` : "";
  return showDefbend(name, params, paramTypes, result, optDecl, noInlineDecl, takesDecl, ig, body);
}
