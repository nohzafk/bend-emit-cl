import { C } from "../context.ts";
import { children, readsVar, ref } from "../ir/node.ts";
import type { Def, Node } from "../ir/node.ts";
import { inlineCallsIn } from "../lower/arena.ts";
import { clQuoteString, identSet } from "../lower/emit.ts";
import { defClTypes } from "../lower/heads.ts";
import { LIMITS } from "../pass/inline.ts";
import { hugeDecl, name_id } from "./naming.ts";
import { showBufferLoop, showFrameLoop } from "./print-frames.ts";
import { show, showLoop } from "./print.ts";

const hasJump = (n: Node): boolean => n.$ === "Jump" || children(n).some(hasJump);

/** The Lisp text of a machine-phase def, including its declarations. */
export function showDef(d: Def): string {
  const fname = name_id("$", d.id);
  const { params: paramTypes, results } = defClTypes(d);
  const ftypeDecl = `(declaim (ftype (function (${paramTypes.join(" ")}) (values ${results.join(" ")} &optional)) ${fname}))\n`;

  const stub = C.DUP_STUBS.get(d.id);
  if (stub !== undefined) {
    const params = d.params.map((p) => show(ref(p.v)));
    const ig = params.length > 0 ? `(declare (ignore ${params.join(" ")}))\n  ` : "";
    return `${ftypeDecl}(defun ${fname} (${params.join(" ")})\n  ${ig}(error ${clQuoteString("bend: " + stub)}))\n`;
  }

  const node = d.body;
  if (node === null) throw new Error(`bend-emit-cl: no body for ${d.id}`);
  const loop = node.$ === "Loop" ? node : null;
  const body = loop ? (loop.buffer ? showBufferLoop(loop) : loop.frames ? showFrameLoop(loop) : showLoop(loop)) : show(node);
  const callees = inlineCallsIn(body);
  const over = (C.INLINE.exp.get(d.id) ?? 0) > LIMITS.caller;
  const noInlineDecl = over && callees.length > 0 ? `(declare (notinline ${callees.join(" ")}))\n  ` : "";

  const params = d.params.map((p, i) => (loop ? "$" + i : show(ref(p.v))));
  const types = loop?.arms.length === 1 && hasJump(loop.arms[0]!.body)
    ? paramTypes.flatMap((ty, i) => (ty === "t" ? [] : [`(type ${ty} ${params[i]})`]))
    : [];
  const typeDecl = types.length > 0 ? `(declare ${types.join(" ")})\n  ` : "";

  // The value-phase loop group identifies defs lowered directly to loops.
  const plain = !loop || d.loop.length === 0;
  const inlineDecl = plain && C.INLINE.inline.has(d.id) ? `(declaim (inline ${fname}))\n` : "";
  const optDecl = plain && (over || (C.INLINE.size.get(d.id) ?? 0) > LIMITS.huge) ? hugeDecl() : "";
  let unused: string[] = [];
  if (plain && loop) {
    const arm = loop.arms[loop.entry]!;
    unused = params.filter((_, i) => {
      const v = arm.params[i]!.v;
      return !readsVar(arm.body, v) && !loop.frames?.sites.some((site) => site.saved.includes(v));
    });
  } else if (!loop) {
    const used = identSet(body);
    unused = params.filter((p) => !used.has(p));
  }
  const ig = unused.length > 0 ? `(declare (ignorable ${unused.join(" ")}))\n  ` : "";
  return `${(loop?.arms.length ?? 1) > 1 ? "" : ftypeDecl}${inlineDecl}(defun ${fname} (${params.join(" ")})\n  ${typeDecl}${optDecl}${noInlineDecl}${ig}${body})\n`;
}
