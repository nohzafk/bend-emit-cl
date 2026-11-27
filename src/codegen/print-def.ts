import { loopSlots } from "./loop-slots.ts";
import { C } from "../context.ts";
import { hasJump, readsVar, ref } from "../ir/node.ts";
import type { Def, Unit } from "../ir/node.ts";
import { inlineCallsIn, lateInlineCallsIn } from "../lower/arena.ts";
import { clQuoteString, identSet } from "../lower/emit.ts";
import { defClTypes } from "../lower/heads.ts";
import { LIMITS } from "../pass/inline.ts";
import { fnSym, hugeDecl } from "./naming.ts";
import { showBufferLoop, showCellLoop, showFrameLoop } from "./print-frames.ts";
import { show, showLoop } from "./print.ts";

/** A defbend header; leave the body and its declarations to the caller. */
export function defbendHead(name: string, params: string[], types: string[], result: string): string {
  return `(defbend ${name} (${params.map((p, i) => `(${p} ${types[i]})`).join(" ")}) ${result}`;
}

/** The Lisp text of a machine-phase def, including its declarations. */
export function showDef(u: Unit, d: Def): string {
  const fname = fnSym(d.id);
  const { params: paramTypes, results } = defClTypes(d);
  const result = d.anyResult ? "*" : results.length === 1 ? results[0]! : `(values${results.map((ty) => " " + ty).join("")})`;

  const stub = C.DUP_STUBS.get(d.id);
  if (stub !== undefined) {
    const params = d.params.map((p) => show(ref(p.v)));
    const ig = params.length > 0 ? `(declare (ignore ${params.join(" ")}))\n  ` : "";
    return `${defbendHead(fname, params, paramTypes, result)}\n  ${ig}(error ${clQuoteString("bend: " + stub)}))\n`;
  }

  const node = d.body;
  if (node === null) throw new Error(`bend-emit-cl: no body for ${d.id}`);
  const loop = node.$ === "Loop" ? node : null;
  const slots = loop && loopSlots(loop);
  const body = loop && slots ? (loop.buffer ? showBufferLoop(loop, slots) : loop.cells ? showCellLoop(loop, slots) : loop.frames ? showFrameLoop(loop, slots) : showLoop(loop, slots)) : show(node);
  const callees = inlineCallsIn(body);
  const over = (u.inline.exp.get(d.id) ?? 0) > LIMITS.caller;
  const barred = [...(over ? callees : []), ...lateInlineCallsIn(body)];
  const noInlineDecl = barred.length > 0 ? `(declare (notinline ${barred.join(" ")}))\n  ` : "";
  // the kept defs every round of this loop calls, expanded here and in the inline defs it calls
  const takes = over ? [] : (u.inline.takes.get(d.id) ?? []).map((k) => fnSym(k));
  const takesDecl = takes.length > 0 ? `(declare (inline ${takes.join(" ")}))\n  ` : "";
  const kept = u.inline.kept.has(d.id) && stub === undefined;

  const params = d.params.map((p, i) => (slots ? slots.names[i]! : show(ref(p.v))));
  const types = loop?.arms.length === 1 && hasJump(loop.arms[0]!.body)
    ? paramTypes.flatMap((ty, i) => (ty === "t" ? [] : [`(type ${ty} ${params[i]})`]))
    : [];
  const typeDecl = types.length > 0 ? `(declare ${types.join(" ")})\n  ` : "";

  // The value-phase loop group identifies defs lowered directly to loops.
  const plain = !loop || d.loop.length === 0;
  const name = u.inline.inline.has(d.id) || kept ? `(${fname} :inline${kept ? " :kept" : ""})` : fname;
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
  const ig = unused.length > 0 ? `(declare (ignorable ${unused.join(" ")}))\n  ` : "";
  return `${defbendHead(name, params, paramTypes, result)}\n  ${typeDecl}${optDecl}${noInlineDecl}${takesDecl}${ig}${body})\n`;
}
