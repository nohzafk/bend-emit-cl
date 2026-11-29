// Read definitions in the Lisp syntax emitted by the compiler and image builder.

export type Form = string | Form[] | { prefix: string; form: Form } | { sign: "+" | "-"; feature: Form; form: Form | undefined };

const whitespace = (c: string) => " \t\n\r\f".includes(c);
const delimiter = (c: string) => whitespace(c) || "();\"'`,".includes(c);

type ReadOptions = { source?: boolean; onList?: (form: Form[], start: number) => void };

// Reads syntax without interning symbols, executing reader macros, or loading the image.
export function* readLisp(text: string, normalize = false, { source, onList }: ReadOptions = {}): Generator<LocatedForm> {
  let depth = 0;
  let itemStarts: number[] = [];
  let headEnd = 0;
  let i = 0;
  const fail = (message: string): never => {
    throw new Error(`${message} at offset ${i}`);
  };

  function skipTrivia() {
    while (i < text.length) {
      if (whitespace(text[i])) i++;
      else if (text[i] === ";") {
        if (source) fail("Unexpected comment in generated definition");
        while (i < text.length && text[i] !== "\n") i++;
      } else if (text.startsWith("#|", i)) {
        if (source) fail("Unexpected comment in generated definition");
        let depth = 1;
        i += 2;
        while (depth > 0 && i < text.length) {
          if (text.startsWith("#|", i)) {
            depth++;
            i += 2;
          } else if (text.startsWith("|#", i)) {
            depth--;
            i += 2;
          } else i++;
        }
        if (depth) fail("Unclosed block comment");
      } else break;
    }
  }

  function required(): Form {
    for (;;) {
      skipTrivia();
      const form = next();
      if (form !== undefined) return form;
    }
  }

  function list(start: number): Form[] {
    const items: Form[] = [];
    const outer = ++depth === 1;
    for (;;) {
      skipTrivia();
      if (text[i] === ")") {
        i++;
        depth--;
        onList?.(items, start);
        return items;
      }
      const itemStart = i;
      const item = next();
      if (item !== undefined) {
        items.push(item);
        if (outer) {
          itemStarts.push(itemStart);
          if (items.length === 2) headEnd = i;
        }
      }
    }
  }

  function next(): Form | undefined {
    const start = i;
    const c = text[i++];
    if (c === undefined || c === ")") return fail("Expected a form");
    if (c === "(") return list(start);
    if (c === '"') {
      while (i < text.length) {
        if (text[i] === '"') return text.slice(start, ++i);
        i += text[i] === "\\" ? 2 : 1;
      }
      return fail("Unclosed string");
    }
    if (c === "'" || c === "`" || c === "," || (c === "#" && text[i] === "'")) {
      if (c === "#" || (c === "," && "@.".includes(text[i] ?? " "))) i++;
      return { prefix: text.slice(start, i), form: required() };
    }
    if (c === "#" && (text[i] === "+" || text[i] === "-")) {
      const sign = text[i++] as "+" | "-";
      const feature = required();
      skipTrivia();
      const form = next();
      if (!source && printForm(feature).toLowerCase() === "sbcl") return sign === "+" ? form : undefined;
      return { sign, feature, form };
    }
    if (c === "#" && text[i] === "(") {
      i++;
      return { prefix: "#", form: list(start + 1) };
    }
    if (c === "#" && text[i] === "\\") {
      i += 2;
      if (i > text.length) return fail("Expected a character after #\\");
      if (!delimiter(text[i - 1])) {
        while (i < text.length && !delimiter(text[i])) i++;
      }
      return text.slice(start, i);
    }
    i = start;
    let bars = false;
    while (i < text.length && (bars || !delimiter(text[i]))) {
      if (text[i] === "\\") i += 2;
      else if (text[i++] === "|") bars = !bars;
    }
    if (bars || i > text.length) return fail("Unclosed symbol escape");
    const token = text.slice(start, i);
    return normalize ? (token.startsWith("#:") ? token.slice(2) : token).toLowerCase() : token;
  }

  for (;;) {
    skipTrivia();
    if (i === text.length) return;
    itemStarts = [];
    headEnd = 0;
    const start = i;
    const form = next();
    if (form !== undefined) yield { form, start, end: i, itemStarts, headEnd };
  }
}

export function printForm(form: Form | undefined): string {
  if (form === undefined) return "";
  if (typeof form === "string") return form;
  if (Array.isArray(form)) return `(${form.map(printForm).join(" ")})`;
  if ("prefix" in form) return form.prefix + printForm(form.form);
  return `#${form.sign}${printForm(form.feature)}${form.form === undefined ? "" : " " + printForm(form.form)}`;
}

export type LocatedForm = { form: Form; start: number; end: number; itemStarts: number[]; headEnd: number };

export type DefForm = {
  kind: "defun" | "defbend";
  name: string;
  nameForm: Form;
  options: Form[];
  params: string[];
  lambdaList: Form;
  bodyIndex: number;
  body: Form[];
  ftype?: Form;
  inline: boolean;
  kept: boolean;
  /** the declaration of the parameters' types that a defbend form makes, or none */
  typed?: Form;
};

/** The header and body of one parsed form; siblings supply the declaims of a defun. */
export function defForm(form: Form, before: Form[] = [], after?: Form): DefForm | undefined {
  if (!Array.isArray(form) || typeof form[0] !== "string") return;
  const kind = form[0].toLowerCase();
  const bend = /^(?:[^:]+::?)?defbend$/.test(kind);
  if (kind !== "defun" && !bend) return;
  const nameForm = bend && Array.isArray(form[1]) ? form[1][0] : form[1];
  const lambda = form[2];
  if (nameForm === undefined || lambda === undefined) return;
  const options = bend && Array.isArray(form[1]) ? form[1].slice(1) : [];
  const name = printForm(nameForm);
  const pairs = Array.isArray(lambda) ? lambda : [];
  const lambdaList = bend ? pairs.map((p) => (Array.isArray(p) ? p[0] : p)) : lambda;
  const params = (Array.isArray(lambdaList) ? lambdaList : []).map((p) => printForm(Array.isArray(p) ? p[0] : p));
  const bodyIndex = bend ? 4 : 3;
  const result = form[3];
  let ftype: Form | undefined;
  if (bend && result !== undefined) {
    const values: Form = result === "*" ? "*" : Array.isArray(result) && result[0] === "values" ? (result.includes("&optional") ? result : [...result, "&optional"]) : ["values", result, "&optional"];
    ftype = ["function", pairs.map((p) => (Array.isArray(p) ? (p[1] ?? "t") : "t")), values];
  } else {
    for (const decl of before) {
      const spec = declaration(decl, "ftype", name, 2);
      if (spec) ftype = spec[1];
    }
  }
  const inline = bend ? options.includes(":inline") : before.some((decl) => declaration(decl, "inline", name));
  const kept = bend ? options.includes(":kept") : declaration(after, "notinline", name) !== undefined;
  const shared = options.includes(":shared-slots");
  const types: Form[] = bend && !shared ? pairs.flatMap((p): Form[] => (Array.isArray(p) && p[1] !== undefined && p[1] !== "t" ? [["type", p[1], p[0]!]] : [])) : [];
  const typed: Form | undefined = types.length > 0 ? ["declare", ...types] : undefined;
  return { kind: bend ? "defbend" : "defun", name, nameForm, options, params, lambdaList, bodyIndex, body: form.slice(bodyIndex), ftype, inline, kept, typed };
}

function declaration(form: Form | undefined, kind: string, name: string, from = 1): Form[] | undefined {
  if (!Array.isArray(form) || form[0] !== "declaim") return;
  return form.slice(1).find((spec): spec is Form[] => Array.isArray(spec) && spec[0] === kind && spec.slice(from).some((item) => printForm(item) === name));
}

export type TextDef = DefForm & { start: number; end: number; formStart: number; formEnd: number; bodyStart: number };

/** The full text span includes a defun's immediately adjacent declarations, not neighboring defs. */
export function defsIn(text: string): TextDef[] {
  const forms = [...readLisp(text)];
  const defs: TextDef[] = [];
  for (const [i, entry] of forms.entries()) {
    const def = defForm(entry.form);
    if (!def) continue;
    let start = entry.start;
    let end = entry.end;
    const before: Form[] = [];
    if (def.kind === "defun") {
      let j = i - 1;
      const inline = forms[j];
      if (declaration(inline?.form, "inline", def.name)) {
        start = inline.start;
        before.unshift(inline.form);
        j--;
      }
      const ftype = forms[j];
      if (declaration(ftype?.form, "ftype", def.name, 2)) {
        start = ftype.start;
        before.unshift(ftype.form);
      }
      const after = forms[i + 1];
      if (declaration(after?.form, "notinline", def.name)) end = after.end;
    }
    defs.push({ ...defForm(entry.form, before, forms[i + 1]?.form)!, start, end, formStart: entry.start, formEnd: entry.end, bodyStart: entry.itemStarts[def.bodyIndex] ?? entry.end - 1 });
  }
  return defs;
}

/** Rewrite only defbend heads, leaving each signature's types and the rest of the file untouched. */
export function rewriteDefbendOptions(text: string, options: (def: DefForm) => Form[] | undefined): string {
  let result = "";
  let from = 0;
  for (const entry of readLisp(text)) {
    const def = defForm(entry.form);
    if (def?.kind !== "defbend") continue;
    const next = options(def);
    if (next === undefined) continue;
    result += text.slice(from, entry.itemStarts[1]) + printForm(next.length ? [def.nameForm, ...next] : def.nameForm);
    from = entry.headEnd;
  }
  return result + text.slice(from);
}

/** True of the options recording a def's provenance rather than changing its expansion. */
export function isOriginOption(option: Form): boolean {
  return option === ":entry" || (Array.isArray(option) && (option[0] === ":from" || option[0] === ":twin"));
}
