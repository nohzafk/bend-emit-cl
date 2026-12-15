import { printForm, readLisp, type Form } from "./def-text.ts";
import { tidyDef } from "./tidy.ts";

type Layout = { form: Form; hasBlock: boolean; opensInline?: boolean; write?: (indent: number) => string };
const flat = (form: Form): Layout => ({ form, hasBlock: false });
const render = (part: Layout, indent: number): string => (part.write ? part.write(indent) : printForm(part.form));
const nextLine = (indent: number): string => "\n" + " ".repeat(indent);

// A broken list has an inline header, followed by one item per line. A broken
// header operand also moves to a line of its own; it never sets a column.
function list(form: Form[], parts: Layout[], header: number, breaks: boolean, hasBlock: boolean): Layout {
  return {
    form,
    hasBlock,
    write: breaks
      ? (indent) => {
          let out = "(";
          let inline = true;
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i]!;
            inline &&= i < header && (i === 0 || !part.write || part.opensInline === true);
            out += inline ? (i === 0 ? "" : " ") + render(part, indent) : nextLine(indent + 2) + render(part, indent + 2);
          }
          return out + ")";
        }
      : undefined,
  };
}

const kind = (head: Form | undefined): string => (typeof head === "string" ? head.toLowerCase().replace(/^cl:/, "") : "");
const binding = (form: Form): Layout => syntax(form, 1, false);
const localFunction = (form: Form): Layout => syntax(form, 2, true);
const condClause = (form: Form): Layout => syntax(form, 0, true, 1);
const caseClause = (form: Form): Layout => syntax(form, 1, true);

// Binding names, parameter lists and case keys are syntax, not calls.
function syntax(form: Form, prefix: number, splitOnBlock: boolean, header = prefix): Layout {
  if (!Array.isArray(form)) return flat(form);
  const parts = form.map((part, i) => (i < prefix ? flat(part) : expr(part)));
  const hasBlock = parts.some((part) => part.hasBlock);
  return list(form, parts, header, (splitOnBlock && hasBlock) || parts.some((part) => part.write), hasBlock);
}

function bindingList(form: Form[], parts: Layout[], splitMany: boolean): Layout {
  const hasBlock = parts.some((part) => part.hasBlock);
  // Bindings stand two columns further in than the body they are bound for.
  const { write, ...rest } = list(form, parts, 0, hasBlock || (splitMany && parts.length > 1), hasBlock);
  return { ...rest, write: write && ((indent) => write(indent + 2)), opensInline: true };
}

function expr(form: Form, isResume = false): Layout {
  if (typeof form === "string") return flat(form);
  if (!Array.isArray(form)) {
    if ("prefix" in form && form.prefix !== "#'") return flat(form);
    if (form.form === undefined) return flat(form);
    const body = expr(form.form);
    return { form, hasBlock: body.hasBlock, write: body.write ? (indent) => ("prefix" in form ? form.prefix + render(body, indent) : "#" + form.sign + printForm(form.feature) + nextLine(indent + 2) + render(body, indent + 2)) : undefined };
  }

  const op = kind(form[0]);
  let header = 1;
  let block = true;
  let splitMany = false;
  let bindingEntry: ((item: Form) => Layout) | undefined;
  let operand: (item: Form, i: number) => Layout = (item) => expr(item);
  switch (op) {
    case "let":
    case "let*":
    case "prog":
    case "prog*":
      header = 2;
      splitMany = op.startsWith("let");
      bindingEntry = binding;
      break;
    case "multiple-value-bind":
      header = 2;
      splitMany = true;
      bindingEntry = flat;
      break;
    case "flet":
    case "labels":
    case "macrolet":
      header = 2;
      bindingEntry = localFunction;
      break;
    case "frame-loop":
      header = 3;
      operand = (item, i) => (i < 3 ? flat(item) : expr(item, i > 3));
      break;
    case "resume":
      block = isResume;
      // The frame's saved slots have the same syntax as loop parameters.
      if (!block) break;
    // fall through
    case "lambda":
    case "tail-loop":
    case "collect-loop":
    case "buffer-loop":
      header = 2;
      operand = (item, i) => (i === 1 ? flat(item) : expr(item));
      break;
    case "if":
      header = 2;
      break;
    case "progn":
    case "tagbody":
      break;
    case "cond":
      operand = condClause;
      splitMany = form.length > 3;
      break;
    case "case":
    case "ecase":
    case "ccase":
    case "typecase":
    case "etypecase":
    case "ctypecase":
      header = 2;
      splitMany = form.length > 4;
      operand = (item, i) => (i === 1 ? expr(item) : caseClause(item));
      break;
    case "quote":
    case "declare":
    case "go":
    case "save":
      return flat(form);
    case "the":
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
    case "destructuring-bind":
      operand = (item, i) => (i === 1 ? flat(item) : expr(item));
    // fall through
    default:
      block = false;
  }
  const group = Array.isArray(form[1]) && bindingEntry ? form[1] : undefined;
  const entries = group && bindingEntry ? group.map(bindingEntry) : [];
  const parts = form.map((item, i) => (i === 0 ? expr(item) : i === 1 && group ? bindingList(group, entries, false) : operand(item, i)));
  const nested = parts.some((part) => part.hasBlock);
  const many = entries.length > 1;
  // Several bindings, or more than two clauses, are one to a line.
  const breaks = (block && (nested || (splitMany && (many || !bindingEntry)))) || parts.some((part) => part.write);
  if (breaks && many && group) parts[1] = bindingList(group, entries, true);
  return list(form, parts, header, breaks, block || nested);
}

/** Tidy and lay out the whole definition, preserving the spelling of unchanged tokens. */
export function layoutDef(text: string): string {
  const [entry, extra] = readLisp(text, false, { source: true });
  if (!entry || extra || !Array.isArray(entry.form) || entry.form[0] !== "defbend") {
    throw new Error("bend-emit-cl: expected one defbend to lay out");
  }
  const def = tidyDef(entry.form);
  const parts = def.map((form, i) => (i < 4 ? flat(form) : expr(form)));
  return render(list(def, parts, 4, true, false), 0) + "\n";
}
