// Lisp forms and readback for the subset of Common Lisp the emitter prints.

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
    if (c === " " || c === "\n" || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === ";") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "(") {
      const l: Sx[] = [];
      stack.at(-1)!.push(l);
      stack.push(l);
      i++;
      continue;
    }
    if (c === ")") {
      if (checked && stack.length === 1) return null;
      stack.pop();
      i++;
      continue;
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
    while (j < src.length && !' \n\t\r()";'.includes(src[j])) j++;
    const atom = src.slice(i, Math.max(j, i + 1));
    // Checked readback accepts the emitter's atoms, not reader abbreviations,
    // dotted lists or dispatch macros other than characters and hex integers.
    if (checked) {
      if (char ? j > src.length || /['`,\f]/.test(atom.slice(3)) : atom === "." || /['`,\f]/.test(atom) || (atom.startsWith("#") && !/^#x[+-]?[\da-f]+$/i.test(atom))) return null;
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
    if (c === " " || c === "\n" || c === "\t" || c === "\r" || c === "(" || c === ")") {
      i++;
      continue;
    }
    if (c === ";") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      i = j + 1;
      continue;
    }
    let j = i;
    if (src.startsWith("#\\", j)) j += 3;
    for (; j < src.length && !' \n\t\r()";'.includes(src[j]); j++) if (src[j] === "|" || src[j] === "\\") return true;
    i = Math.max(j, i + 1);
  }
  return false;
}
