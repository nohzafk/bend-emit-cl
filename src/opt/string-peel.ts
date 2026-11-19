// ---- String Peel Optimization Pass (strpeel for Common Lisp) ----
// When a function parameter is a String that is only ever inspected at its head
// (`bstr-empty-p`, `bstr-head`) or advanced by one character (`bstr-tail`) in a
// tail-call loop, carry `(string, fixnum-index, fixnum-length)` in registers
// instead of allocating a `bstr-slice` struct per character.

export function occIdent(text: string, id: string): number {
  const esc = id.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![A-Za-z0-9_$+-])${esc}(?![A-Za-z0-9_$+-])`, "g");
  return [...text.matchAll(re)].length;
}

// Replace every call (f a b ...) in text, whose arguments may hold nested forms, by
// what rep returns for the whole call and the text of its arguments.
export function replaceCalls(text: string, f: string, rep: (whole: string, argStr: string) => string): string {
  const open = `(${f} `;
  let out = "";
  let from = 0;
  for (;;) {
    const at = text.indexOf(open, from);
    if (at < 0) return out + text.slice(from);
    let depth = 0;
    let inStr = false;
    let end = -1;
    for (let i = at; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (ch === "\\") i++;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "(") depth++;
      else if (ch === ")" && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) return out + text.slice(from);
    out += text.slice(from, at) + rep(text.slice(at, end + 1), text.slice(at + open.length, end));
    from = end + 1;
  }
}

export function splitSexpArgs(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      cur += ch;
      if (ch === "\\" && i + 1 < s.length) cur += s[++i];
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth--;
      cur += ch;
    } else if (/\s/.test(ch) && depth === 0) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

