import { reportRef } from "../report.ts";
import type { Sx } from "./strictness.ts";

// The names a binding list or lambda list binds.
export function sx_bound(list: Sx): string[] {
  if (typeof list === "string") return [];
  return list.flatMap((b) => (typeof b === "string" ? [b] : typeof b[0] === "string" ? [b[0]] : []));
}

// For the report: where a pair is used whole, by the head of the form around it, in words.
export function pairUseAt(h: string | undefined): string {
  if (h === undefined) return "not only through its two components";
  if (h.startsWith("$")) return `passed to ${reportRef(h)}`;
  if (h === "make-tuple") return "put into a pair";
  if (h === "lambda" || h === "cl:lambda" || h === "function") return "inside a closure";
  if (h === "make-bthunk") return "inside a thunk";
  if (h === "funcall") return "passed to a closure";
  if (h.startsWith("make-")) return "stored in a record";
  return `in the Lisp form ${h}`;
}

// For the report: why a pass that reads a def's Lisp back did not read it.
export const readBackWhy = {
  several: (def: string): string =>
    `its Lisp text also holds ${[...def.matchAll(/^\(defun (\S+)/gm)].slice(1).map((m) => m[1]).join(", ")}, and the pass reads only a def emitted alone`,
  unreadable: "a symbol in its Lisp holds | or \\, which the pass cannot read back",
  notDeclaim: "its Lisp has a form beside the defun that is not a declaration",
  name: "its defun has a name or a parameter list the pass does not read",
  lambdaList: "its defun has a lambda-list keyword (&optional, &rest, ...)",
  body: "its body is more than one form",
};
