import type { Form } from "./def-text.ts";

type Rule = "R1" | "R2" | "R3" | "R4";
const kind = (x: Form | undefined) => (typeof x === "string" ? x.toLowerCase() : "");
const headed = (x: Form | undefined, name: string): x is Form[] => Array.isArray(x) && kind(x[0]) === name;

/** Rewrite code in a defbend, without treating syntax lists as calls. */
export function tidyDef(form: Form[], onRewrite?: (rule: Rule) => void): Form[] {
  // A singleton inner let* must still be a let* when its parent looks for a merge.
  const visit = (form: Form, singletons: boolean): Form => {
    if (typeof form === "string") return form;
    const expr = (x: Form) => visit(x, singletons);
    if (!Array.isArray(form)) {
      if ("prefix" in form) {
        return form.prefix === "#'" && (headed(form.form, "lambda") || headed(form.form, "cl:lambda")) ? { ...form, form: expr(form.form) } : form;
      }
      return form.form === undefined ? form : { ...form, form: expr(form.form) };
    }
    const head = form[0];
    const from = (start: number) => form.map((x, i) => (i < start ? x : expr(x)));
    const bind = (x: Form): Form => (Array.isArray(x) ? x.map((b) => (Array.isArray(b) ? b.map((y, i) => (i === 1 ? expr(y) : y)) : b)) : x);
    let out: Form[];
    switch (kind(head)) {
      case "quote":
      case "cl:quote":
      case "declare":
      case "cl:declare":
      case "go":
      case "cl:go":
      case "save": // frame-loop's list of slots, not a function call
        return form;
      case "function":
      case "cl:function":
        return headed(form[1], "lambda") || headed(form[1], "cl:lambda") ? from(1) : form;
      case "defbend":
        return from(4);
      case "frame-loop": // slots and result type precede the body and resume clauses
        return from(3);
      case "flet":
      case "cl:flet":
      case "labels":
      case "cl:labels":
        out = from(2);
        if (Array.isArray(form[1])) {
          out[1] = form[1].map((f) => (Array.isArray(f) ? f.map((x, i) => (i < 2 ? x : expr(x))) : f));
        }
        return out;
      case "multiple-value-bind":
      case "cl:multiple-value-bind":
      case "destructuring-bind":
      case "cl:destructuring-bind":
      case "lambda":
      case "cl:lambda":
      case "tail-loop":
      case "collect-loop":
      case "buffer-loop":
      case "resume":
      case "the":
      case "cl:the":
      case "array-new-as":
      case "array-leaf-as":
      case "array-set-as":
      case "array-ref-as":
      case "array-get-as":
      case "array-get-values-as":
      case "array-get-unchecked-as":
      case "array-get-unchecked-values-as":
      case "array-swap-as":
      case "array-swap-values-as":
      case "block":
      case "cl:block":
      case "return-from":
      case "cl:return-from":
      case "multiple-value-setq":
      case "cl:multiple-value-setq":
        return from(2);
      case "prog":
      case "prog*":
      case "cl:prog":
      case "cl:prog*":
      case "let":
      case "let*":
      case "cl:let":
      case "cl:let*":
        out = from(2);
        if (form[1] !== undefined) out[1] = bind(form[1]);
        break;
      case "case":
      case "cl:case":
      case "ecase":
      case "cl:ecase":
      case "cond":
      case "cl:cond": {
        const cond = kind(head) === "cond" || kind(head) === "cl:cond";
        out = form.map((x, i) => (i === 0 ? x : !cond && i === 1 ? expr(x) : Array.isArray(x) ? x.map((y, j) => (!cond && j === 0 ? y : expr(y))) : x));
        break;
      }
      default:
        out = from(1);
        if (headed(head, "lambda") || headed(head, "cl:lambda")) out[0] = expr(head);
    }

    if (singletons) {
      if (headed(out, "let*") && Array.isArray(out[1]) && out[1].length === 1) {
        onRewrite?.("R3");
        out[0] = "let";
      }
      return out;
    }
    if (headed(out, "cond") && out.length === 3) {
      const [, yes, no] = out;
      if (Array.isArray(yes) && yes.length === 2 && Array.isArray(no) && no.length === 2 && kind(no[0]) === "t") {
        onRewrite?.("R1");
        return ["if", yes[0]!, yes[1]!, no[1]!];
      }
    }
    if (headed(out, "let*") && Array.isArray(out[1])) {
      let body = 2;
      while (headed(out[body], "declare") || headed(out[body], "cl:declare")) body++;
      const inner = out[body];
      if (out.length === body + 1 && headed(inner, "let*") && Array.isArray(inner[1])) {
        onRewrite?.("R2");
        return [head!, [...out[1], ...inner[1]], ...out.slice(2, body), ...inner.slice(2)];
      }
    }
    if ((headed(out, "progn") || headed(out, "cl:progn")) && out.length === 2) {
      onRewrite?.("R4");
      return out[1]!;
    }
    return out;
  };
  return visit(visit(form, false), true) as Form[];
}
