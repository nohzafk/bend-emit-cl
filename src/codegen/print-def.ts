import { C } from "../context.ts";
import { ref } from "../ir/node.ts";
import type { Def } from "../ir/node.ts";
import { inlineCallsIn } from "../lower/arena.ts";
import { clQuoteString, identSet } from "../lower/emit.ts";
import { clTy } from "../lower/heads.ts";
import { LIMITS } from "../pass/inline.ts";
import { hugeDecl, name_id } from "./naming.ts";
import { showBufferLoop, showFrameLoop } from "./print-frames.ts";
import { show, showLoop } from "./print.ts";

/** The Lisp text of a machine-phase def, including its declarations. */
export function showDef(d: Def): string {
  const fname = name_id("$", d.id);
  const paramTypes = d.params.map((p) => (p.mode === "lazy" ? "t" : clTy(p.v.ty)));
  const retType = d.ret.k === "values" ? d.ret.of.map(clTy).join(" ") : clTy(d.ret);
  const ftypeDecl = `(declaim (ftype (function (${paramTypes.join(" ")}) (values ${retType} &optional)) ${fname}))\n`;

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

  // A loop keeps the file's optimization policy; a loop shared by several defs has no ftype declaration.
  if (loop) {
    const params = d.params.map((_, i) => `$${i}`);
    return `${loop.arms.length > 1 ? "" : ftypeDecl}(defun ${fname} (${params.join(" ")})\n  ${noInlineDecl}${body})\n`;
  }

  // The inline decision is made on the value-phase body.
  const inlineDecl = C.INLINE.inline.has(d.id) ? `(declaim (inline ${fname}))\n` : "";
  const optDecl = over || (C.INLINE.size.get(d.id) ?? 0) > LIMITS.huge ? hugeDecl() : "";
  const used = identSet(body);
  const params = d.params.map((p) => show(ref(p.v)));
  const unused = params.filter((p) => !used.has(p));
  const ig = unused.length > 0 ? `(declare (ignorable ${unused.join(" ")}))\n  ` : "";
  return `${ftypeDecl}${inlineDecl}(defun ${fname} (${params.join(" ")})\n  ${optDecl}${noInlineDecl}${ig}${body})\n`;
}
