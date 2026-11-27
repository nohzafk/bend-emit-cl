import { readLisp, type Form } from "./def-text.ts";

const WIDTH = 112;
const bindings = new Set([
  "let", "let*", "cl:let", "cl:let*", "multiple-value-bind", "cl:multiple-value-bind",
  "lambda", "cl:lambda", "destructuring-bind", "cl:destructuring-bind", "cl:prog", "cl:prog*",
  "tail-loop", "collect-loop", "buffer-loop", "frame-loop", "resume",
]);
const special = new Set(["progn", "cl:progn", "declare", "locally", "cl:locally"]);
const clauses = new Set(["cl:case", "cl:ecase", "case", "ecase"]);

/** Lay out the whole definition, preserving the spelling of each Lisp token. */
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
  // A wide atom cannot be split; give it the closest indentation that fits.
  function line(indent: number, next?: Form) {
    if (typeof next === "string") indent = Math.min(indent, Math.max(0, WIDTH - next.length));
    write("\n" + " ".repeat(indent));
  }
  function fits(form: Form, after = 0, at = col): boolean {
    const s = flatten(form);
    return !s.includes("\n") && at + s.length + after <= WIDTH;
  }

  type Role = "expr" | "items" | "clause" | "def";
  function formAt(form: Form, after = 0, role: Role = "expr"): void {
    if (typeof form === "string" || (role !== "def" && fits(form, after))) {
      write(flatten(form));
      return;
    }
    if (!Array.isArray(form)) {
      if ("prefix" in form) {
        write(form.prefix);
        formAt(form.form, after);
      } else {
        write("#" + form.sign);
        formAt(form.feature);
        if (form.form !== undefined) {
          if (fits(form.form, after, col + 1)) write(" ");
          else line(2);
          formAt(form.form, after);
        }
      }
      return;
    }
    const indent = col;
    const [head, ...args] = form;
    write("(");
    const end = after + 1;
    const close = () => {
      if (col + end > WIDTH) line(indent);
      write(")");
    };
    if (head === undefined) { close(); return; }
    const following = (start: number, at = indent + 2, childRole: Role = "expr") => {
      for (let i = start; i < args.length; i++) {
        line(at, args[i]);
        formAt(args[i]!, i === args.length - 1 ? end : 0, childRole);
      }
    };
    const header = (i: number, childRole: Role = "expr") => {
      const item = args[i];
      if (item === undefined) return col;
      const rest = i === args.length - 1 ? end : 0;
      if (fits(item, rest, col + 1) || (Array.isArray(item) && col + 2 < WIDTH)) write(" ");
      else line(indent + 2, item);
      const start = col;
      formAt(item, rest, childRole);
      return start;
    };
    const kind = typeof head === "string" ? head : "";
    if (role === "items" || role === "clause") {
      const pad = indent + 1;
      if (role === "items" && !fits(head, args.length === 0 ? end : 0)) line(pad, head);
      formAt(head, args.length === 0 ? end : 0);
      following(0, pad);
    } else {
      formAt(head, args.length === 0 ? end : 0);
      if (role === "def") {
        header(0);
        header(1, "items");
        // A wide parameter list can leave no room for the result on its closing line.
        if (args[2] !== undefined && !fits(args[2], 0, col + 1)) {
          line(indent + 2, args[2]);
          formAt(args[2]);
        } else header(2);
        following(3);
      } else if (bindings.has(kind)) {
        header(0, "items");
        const n = kind === "frame-loop" || kind.endsWith("multiple-value-bind") || kind.endsWith("destructuring-bind") ? 2 : 1;
        if (n === 2) header(1);
        following(n);
      } else if (kind === "cond" || kind === "cl:cond") {
        following(0, indent + 2, "clause");
      } else if (clauses.has(kind)) {
        header(0);
        following(1, indent + 2, "clause");
      } else if (kind === "if" || kind === "cl:if") {
        const at = header(0);
        following(1, at);
      } else if (special.has(kind)) {
        following(0);
      } else if (args[0] !== undefined && fits(args[0], args.length === 1 ? end : 0, col + 1)) {
        const at = col + 1;
        header(0);
        following(1, at);
      } else {
        following(0);
      }
    }
    close();
  }
  formAt(entry.form, 0, "def");
  return output + "\n";
}
