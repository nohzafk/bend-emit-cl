// ---- Strictness Pass ----
// Asks of a body's form (codegen/form.ts) whether running it always forces a
// parameter. The forms are few: cond, if, and/or, let/let*, the loop forms,
// calls. A call evaluates all its arguments; a lambda, a thunk or a bpass
// evaluates nothing. sx_parse reads text as such forms, for the passes that
// work on emitted text.

export type Sx = string | Sx[];

export function sx_parse(src: string): Sx[];
export function sx_parse(src: string, checked: true): Sx[] | null;
export function sx_parse(src: string, checked = false): Sx[] | null {
  if (checked && sx_unreadable(src)) return null;
  const out: Sx[] = [];
  const stack: Sx[][] = [out];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\n" || c === "\t" || c === "\r") { i++; continue; }
    if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "(") { const l: Sx[] = []; stack.at(-1)!.push(l); stack.push(l); i++; continue; }
    if (c === ")") {
      if (checked && stack.length === 1) return null;
      stack.pop(); i++; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (checked && j >= src.length) return null;
      stack.at(-1)!.push(src.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    const char = src.startsWith("#\\", j);
    if (char) j += 3;
    while (j < src.length && !" \n\t\r()\";".includes(src[j])) j++;
    const atom = src.slice(i, Math.max(j, i + 1));
    // Checked readback accepts the emitter's atoms, not reader abbreviations,
    // dotted lists or dispatch macros other than characters and hex integers.
    if (checked) {
      if (char ? j > src.length || /['`,\f]/.test(atom.slice(3)) :
        atom === "." || /['`,\f]/.test(atom) || (atom.startsWith("#") && !/^#x[+-]?[\da-f]+$/i.test(atom))) return null;
    }
    stack.at(-1)!.push(atom);
    i = Math.max(j, i + 1);
  }
  return checked && stack.length !== 1 ? null : out;
}

// True when src holds text sx_parse does not read as Lisp does: a | or a \ in
// a symbol, which quotes or escapes characters there (|a b|, a\ b), or the |
// of a #|block comment|#. sx_parse would split such a symbol, or read the
// comment as forms. A | or \ in a string, in a ; comment or as the character
// of #\| is read alike by both. A pass that reads a def back and prints it
// leaves such a def as it is.
export function sx_unreadable(src: string): boolean {
  if (!src.includes("|") && !src.includes("\\")) return false;
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\n" || c === "\t" || c === "\r" || c === "(" || c === ")") { i++; continue; }
    if (c === ";") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      i = j + 1;
      continue;
    }
    let j = i;
    if (src.startsWith("#\\", j)) j += 3;
    for (; j < src.length && !" \n\t\r()\";".includes(src[j]); j++) if (src[j] === "|" || src[j] === "\\") return true;
    i = Math.max(j, i + 1);
  }
  return false;
}

export function sx_strict(f: Sx, p: string): boolean {
  if (typeof f === "string") return f === p;
  if (f.length === 0) return false;
  const [h, ...xs] = f;
  const any = (ys: Sx[]) => ys.some((y) => sx_strict(y, p));
  if (typeof h !== "string") return any(f);
  switch (h) {
    case "bpass": case "beager": case "make-bthunk": case "make-bchain": case "lambda": case "quote": case "function": case "declare":
    case "cl:go":
      return false;
    case "and": case "or":
      return xs.length > 0 && sx_strict(xs[0], p);
    case "if":
      return sx_strict(xs[0], p) || (sx_strict(xs[1], p) && sx_strict(xs[2] ?? "nil", p));
    case "cond": {
      const go = (i: number): boolean => {
        if (i >= xs.length) return false;
        const cl = xs[i] as Sx[];
        const [c, ...body] = cl;
        const last = i === xs.length - 1;
        if (last && c === "t") return any(body);
        return sx_strict(c, p) || (any(body) && go(i + 1));
      };
      return go(0);
    }
    case "let": case "let*": {
      const binds = (xs[0] as Sx[]) ?? [];
      return binds.some((b) => Array.isArray(b) && b.length > 1 && sx_strict(b[1], p)) || any(xs.slice(1));
    }
    case "cl:prog":
      return any(xs.slice(1));
    case "the":
      return sx_strict(xs[1], p);
    default:
      return any(xs);
  }
}

