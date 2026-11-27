import { readLisp, type Form } from "./def-text.ts";
import { tidyDef } from "./tidy.ts";

const WIDTH = 112;
const ALIGN_LIMIT = 16;
const valueBindings = new Set([
  "multiple-value-bind", "cl:multiple-value-bind", "destructuring-bind", "cl:destructuring-bind",
]);
const letForms = new Set(["let", "let*", "cl:let", "cl:let*"]);
const bindings = new Set([
  "lambda", "cl:lambda", "cl:prog", "cl:prog*",
  "tail-loop", "collect-loop", "buffer-loop", "frame-loop", "resume",
]);
const special = new Set(["progn", "cl:progn", "declare", "locally", "cl:locally"]);
const clauses = new Set(["cl:case", "cl:ecase", "case", "ecase"]);

/** Tidy and lay out the whole definition, preserving the spelling of unchanged tokens. */
export function layoutDef(text: string): string {
  const [entry, extra] = readLisp(text, false, { source: true });
  if (!entry || extra || !Array.isArray(entry.form) || entry.form[0] !== "defbend") {
    throw new Error("bend-emit-cl: expected one defbend to lay out");
  }
  const flat = new Map<Form, string>();
  function flatten(form: Form): string {
    if (typeof form === "string") return form;
    let s = flat.get(form);
    if (s === undefined) {
      s = Array.isArray(form) ? "(" + form.map(flatten).join(" ") + ")" :
        "prefix" in form ? form.prefix + flatten(form.form) :
        "#" + form.sign + flatten(form.feature) + (form.form === undefined ? "" : " " + flatten(form.form));
      flat.set(form, s);
    }
    return s;
  }

  let output = "";
  let col = 0;
  function write(s: string) {
    output += s;
    const nl = s.lastIndexOf("\n");
    col = nl < 0 ? col + s.length : s.length - nl - 1;
  }
  function line(indent: number) {
    write("\n" + " ".repeat(indent));
  }
  function fits(form: Form, after = 0, at = col): boolean {
    const s = flatten(form);
    return !s.includes("\n") && at + s.length + after <= WIDTH;
  }

  type Role = "expr" | "items" | "let-items" | "binding" | "clause" | "def";
  function formAt(form: Form, after = 0, role: Role = "expr"): void {
    if (typeof form === "string" || (role !== "def" && fits(form, after))) {
      write(flatten(form));
      return;
    }
    const indent = col;
    if (!Array.isArray(form)) {
      if ("prefix" in form) {
        write(form.prefix);
        formAt(form.form, after);
      } else {
        write("#" + form.sign);
        formAt(form.feature, form.form === undefined ? after : 0);
        if (form.form !== undefined) {
          if (fits(form.form, after, col + 1)) write(" ");
          else line(indent + 2);
          formAt(form.form, after);
        }
      }
      return;
    }
    const [head, ...args] = form;
    write("(");
    // Pass the space for all closing parentheses to the last child, not to a new line.
    const end = after + 1;
    if (head === undefined) { write(")"); return; }
    const rest = (i: number) => i === args.length - 1 ? end : 0;
    const following = (start: number, at = indent + 2, childRole: Role = "expr") => {
      for (let i = start; i < args.length; i++) {
        line(at);
        formAt(args[i]!, rest(i), childRole);
      }
    };
    const header = (i: number, childRole: Role = "expr", openList = false) => {
      const item = args[i];
      if (item === undefined) return;
      if (fits(item, rest(i), col + 1) ||
          (openList && Array.isArray(item) && col + 2 < WIDTH)) write(" ");
      else line(indent + 2);
      formAt(item, rest(i), childRole);
    };
    const kind = typeof head === "string" ? head : "";
    if (role === "items" || role === "let-items" || role === "clause") {
      const pad = indent + 1;
      const childRole = role === "let-items" ? "binding" : "expr";
      const headRest = args.length === 0 ? end : 0;
      if (role === "items" && !fits(head, headRest)) line(pad);
      formAt(head, headRest, childRole);
      following(0, pad, childRole);
    } else {
      formAt(head, args.length === 0 ? end : 0);
      if (role === "def") {
        header(0);
        header(1, "items", true);
        header(2);
        following(3);
      } else if (role === "binding") {
        following(0);
      } else if (valueBindings.has(kind)) {
        const value = args[1];
        const together = args[0] !== undefined && value !== undefined &&
          fits(args[0], 0, col + 1) && fits(value, rest(1), col + 2 + flatten(args[0]).length);
        header(0, "items", true);
        if (value !== undefined) {
          if (together) write(" ");
          else line(indent + 4);
          formAt(value, rest(1));
        }
        following(2);
      } else if (letForms.has(kind)) {
        header(0, "let-items", true);
        following(1);
      } else if (bindings.has(kind)) {
        header(0, "items", true);
        const n = kind === "frame-loop" ? 2 : 1;
        if (n === 2) header(1);
        following(n);
      } else if (kind === "cond" || kind === "cl:cond") {
        following(0, indent + 2, "clause");
      } else if (clauses.has(kind)) {
        header(0);
        following(1, indent + 2, "clause");
      } else if (special.has(kind)) {
        following(0);
      } else if (args[0] !== undefined && fits(args[0], rest(0), col + 1)) {
        const at = col + 1;
        header(0);
        following(1, at - indent <= ALIGN_LIMIT ? at : indent + 2);
      } else {
        following(0);
      }
    }
    write(")");
  }
  formAt(tidyDef(entry.form), 0, "def");
  return output + "\n";
}
