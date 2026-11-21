// bun bench/score-names.ts <gen-dir> [--against <gen-dir>]
// Lists the names hand-written Lisp can refer to in a generated directory. Each row is
// module, kind, name, detail (tab-separated). Names beginning with $ are omitted.
//   order    module id                              1-based position in ORDER
//   package  defpackage name                        :use names in file order
//   export   each :export name                      empty
//   shadow   each :shadow name                      empty
//   struct   defstruct name                         constructor, parameters, slots
//   fun      defun, defgeneric, defmethod name       lambda list
//   macro    defmacro, define-compiler-macro name    lambda list
//   var      defparameter, defvar, defconstant,     defining operator
//            defglobal, define-load-time-global name
//   type     deftype name                           lambda list and expansion
//   ftype    each function in a declaim ftype       declared type
//   other    any remaining operator                second element, up to 80 characters
// in-package and non-ftype declarations emit no rows. eval-when, progn, macrolet, let
// and locally expose their body forms. #+sbcl keeps a form, #-sbcl drops it, and any
// other feature test is listed as other. Rows sort by kind, name and detail within each
// module in ORDER. Comparison prints only removed (-) and added (+) rows.
// Exit 0: listed successfully or equal; 1: different; 2: bad arguments or missing path.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

type Form = string | Form[] | { prefix: string; form: Form }
  | { sign: "+" | "-"; feature: Form; form: Form | undefined };

const whitespace = (c: string) => " \t\n\r\f".includes(c);
const delimiter = (c: string) => whitespace(c) || "();\"'`,".includes(c);

// Reads syntax without interning symbols, executing reader macros, or loading the image.
function* read(text: string): Generator<Form> {
  let i = 0;
  const fail = (message: string): never => { throw new Error(`${message} at offset ${i}`); };

  function skipTrivia() {
    while (i < text.length) {
      if (whitespace(text[i])) i++;
      else if (text[i] === ";") {
        while (i < text.length && text[i] !== "\n") i++;
      } else if (text.startsWith("#|", i)) {
        let depth = 1;
        i += 2;
        while (depth > 0 && i < text.length) {
          if (text.startsWith("#|", i)) { depth++; i += 2; }
          else if (text.startsWith("|#", i)) { depth--; i += 2; }
          else i++;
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

  function list(): Form[] {
    const items: Form[] = [];
    for (;;) {
      skipTrivia();
      if (text[i] === ")") { i++; return items; }
      const item = next();
      if (item !== undefined) items.push(item);
    }
  }

  function next(): Form | undefined {
    const start = i;
    const c = text[i++];
    if (c === undefined || c === ")") return fail("Expected a form");
    if (c === "(") return list();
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
      if (print(feature) === "sbcl") return sign === "+" ? form : undefined;
      return { sign, feature, form };
    }
    if (c === "#" && text[i] === "(") {
      i++;
      return { prefix: "#", form: list() };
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
    return (token.startsWith("#:") ? token.slice(2) : token).toLowerCase();
  }

  for (;;) {
    skipTrivia();
    if (i === text.length) return;
    const form = next();
    if (form !== undefined) yield form;
  }
}

function print(form: Form | undefined): string {
  if (form === undefined) return "";
  if (typeof form === "string") return form;
  if (Array.isArray(form)) return `(${form.map(print).join(" ")})`;
  if ("prefix" in form) return form.prefix + print(form.form);
  return `#${form.sign}${print(form.feature)}${form.form === undefined ? "" : " " + print(form.form)}`;
}

function designator(form: Form | undefined): string {
  const name = print(form);
  return name.startsWith('"') ? name.slice(1, -1).replace(/\\(.)/gs, "$1").toLowerCase() : name;
}

// An escaped symbol, a package-qualified symbol and a SETF name can all name an internal function.
function internal(form: Form | undefined): boolean {
  if (Array.isArray(form)) return form[0] === "setf" && internal(form[1]);
  if (typeof form !== "string" || !form.includes("$")) return false;
  let bars = false;
  let first = "";
  for (let i = 0; i < form.length; i++) {
    const c = form[i];
    if (c === "\\") first ||= form[++i];
    else if (c === "|") bars = !bars;
    else if (c === ":" && !bars) first = "";
    else first ||= c;
  }
  return first === "$";
}

type Fact = [kind: string, name: string, detail: string];

function collect(form: Form, facts: Fact[]): void {
  function add(kind: string, name: Form | undefined, detail = "", displayed = print(name)) {
    if (!internal(name) && !displayed.startsWith("$")) facts.push([kind, displayed, detail]);
  }
  if (typeof form === "string") return;
  if (!Array.isArray(form)) {
    if ("feature" in form) add("other", `#+${print(form.feature)}`, print(form.form).slice(0, 80));
    else if (form.prefix === "'" || form.prefix === "#'") {
      add("other", form.prefix === "'" ? "quote" : "function", print(form.form).slice(0, 80));
    }
    return;
  }

  const [op, name, ...tail] = form;
  switch (op) {
    case "defpackage": {
      const uses: string[] = [];
      for (const option of tail) {
        if (!Array.isArray(option)) continue;
        const [key, ...names] = option;
        if (key === ":use") uses.push(...names.map(designator));
        if (key === ":export" || key === ":shadow") {
          for (const sym of names) add(key.slice(1), sym, "", designator(sym));
        }
      }
      add("package", name, uses.join(" "), designator(name));
      break;
    }
    case "defstruct": {
      const [struct, ...options] = Array.isArray(name) ? name : [name];
      const defaultName = `make-${print(struct)}`;
      const constructors: string[] = [];
      let hasOption = false;
      for (const option of options) {
        if (!Array.isArray(option) || option[0] !== ":constructor") continue;
        hasOption = true;
        const [, ctor, params] = option;
        if (ctor !== "nil") constructors.push(ctor === undefined ? defaultName : print(ctor));
        if (params !== undefined && ctor !== "nil") constructors.push(print(params));
      }
      if (!hasOption) constructors.push(defaultName);
      const slots = tail.filter((slot) => !(typeof slot === "string" && slot.startsWith('"')));
      add("struct", struct, [...constructors, ...slots.map((slot) => print(Array.isArray(slot) ? slot[0] : slot))].join(" "));
      break;
    }
    case "defun": case "defgeneric":
      add("fun", name, print(tail[0]));
      break;
    case "defmethod":
      add("fun", name, print(tail.find((item) => Array.isArray(item) || item === "nil")));
      break;
    case "defmacro": case "define-compiler-macro":
      add("macro", name, print(tail[0]));
      break;
    case "defparameter": case "defvar": case "defconstant":
    case "defglobal": case "sb-ext:defglobal": case "sb-ext::defglobal":
    case "define-load-time-global": case "sb-ext:define-load-time-global": case "sb-ext::define-load-time-global":
      add("var", name, op);
      break;
    case "deftype":
      add("type", name, tail.map(print).join(" "));
      break;
    case "declaim":
      for (const spec of form.slice(1)) {
        if (!Array.isArray(spec) || spec[0] !== "ftype") continue;
        const [, type, ...names] = spec;
        for (const fn of names) add("ftype", fn, print(type));
      }
      break;
    case "in-package":
      break;
    case "progn": case "locally":
      for (const child of form.slice(1)) collect(child, facts);
      break;
    case "eval-when": case "macrolet": case "let":
      for (const child of tail) collect(child, facts);
      break;
    default:
      if (op !== undefined) add("other", op, print(name).slice(0, 80));
  }
}

function compareFacts(a: Fact, b: Fact): number {
  for (const i of [0, 1, 2] as const) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

// Literal whitespace in a string or escaped symbol must not create another TSV column or row.
const field = (text: string) => text.replace(/\t/g, "\\t").replace(/\r/g, "\\r").replace(/\n/g, "\\n");

function listing(dir: string): [id: string, lines: string[]][] {
  statSync(dir);
  const order = readFileSync(join(dir, "ORDER"), "utf8").split(/\r?\n/).filter((id) => id !== "");
  return order.map((id, index) => {
    const facts: Fact[] = [["order", id, String(index + 1)]];
    const text = readFileSync(join(dir, id + ".lisp"), "utf8");
    for (const form of read(text)) collect(form, facts);
    return [id, facts.sort(compareFacts).map((fact) => [id, ...fact].map(field).join("\t"))];
  });
}

function group(list: ReturnType<typeof listing>): Map<string, string[]> {
  const modules = new Map<string, string[]>();
  for (const [id, lines] of list) {
    const rows = modules.get(id);
    if (rows) {
      for (const line of lines) rows.push(line);
    } else modules.set(id, lines);
  }
  return modules;
}

function only(a: string[], b: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of b) counts.set(line, (counts.get(line) ?? 0) + 1);
  return a.filter((line) => {
    const count = counts.get(line) ?? 0;
    if (count === 0) return true;
    counts.set(line, count - 1);
    return false;
  });
}

if (import.meta.main) {
  const [dir, option, against, ...extra] = process.argv.slice(2);
  if (!dir || (option !== undefined && (option !== "--against" || !against || extra.length))) {
    console.error("Usage: bun bench/score-names.ts <gen-dir> [--against <gen-dir>]");
    process.exit(2);
  }
  try {
    const a = listing(dir);
    if (against === undefined) {
      const rows = a.flatMap(([, rows]) => rows);
      if (rows.length) console.log(rows.join("\n"));
    } else {
      const aModules = group(a);
      const b = group(listing(against));
      const changes: string[] = [];
      for (const id of new Set([...aModules.keys(), ...b.keys()])) {
        const left = aModules.get(id) ?? [];
        const right = b.get(id) ?? [];
        for (const row of only(left, right)) changes.push("- " + row);
        for (const row of only(right, left)) changes.push("+ " + row);
      }
      if (changes.length) {
        console.log(changes.join("\n"));
        process.exitCode = 1;
      }
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw error;
    console.error("Missing path: " + err.path);
    process.exitCode = 2;
  }
}
