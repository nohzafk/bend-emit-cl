// Compare printed Bend values without treating a missing subvalue as a missing whole answer.
export const printedLiteral = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/sy;
const operation = /F32\.[a-z][a-z0-9_.]*\(/y;
const escape = /\\u\{([\da-f]+)\}|\\./isy;
const closing: Record<string, string> = { "(": ")", "{": "}", "[": "]" };

type Hole = { start: number; end: number; kind: "term" } | { start: number; end: number; kind: "character"; quote: string };

function at(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(s);
}

function groupEnd(s: string, i: number): number {
  const stack = [closing[s[i++]]];
  while (i < s.length) {
    const text = at(printedLiteral, s, i);
    if (text) { i += text[0].length; continue; }
    const c = s[i++];
    if (Object.hasOwn(closing, c)) stack.push(closing[c]);
    else if (")}]".includes(c)) {
      if (c !== stack.pop()) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

function holes(s: string): Hole[] {
  const out: Hole[] = [];
  for (let i = 0; i < s.length;) {
    const text = at(printedLiteral, s, i);
    if (text) {
      const end = i + text[0].length;
      for (i++; i < end - 1;) {
        const e = at(escape, s, i);
        if (!e) { i++; continue; }
        const cp = e[1] ? parseInt(e[1], 16) : 0;
        if (cp > 0x10ffff || (0xd800 <= cp && cp <= 0xdfff)) {
          out.push({ start: i, end: i + e[0].length, kind: "character", quote: text[0][0] });
        }
        i += e[0].length;
      }
      i = end;
      continue;
    }
    const op = (i === 0 || !/[\w.]/.test(s[i - 1])) && at(operation, s, i);
    const end = op ? groupEnd(s, i + op[0].length - 1) : -1;
    if (end < 0) { i++; continue; }
    out.push({ start: i, end, kind: "term" });
    i = end;
  }
  return out;
}

function characterEnd(s: string, i: number, quote: string): number {
  if (s[i] === "\\") {
    const e = at(escape, s, i);
    return e && (e[1] || /^[\\'"nrt0]$/.test(e[0][1])) ? i + e[0].length : -1;
  }
  const cp = s.codePointAt(i);
  return cp === undefined || s[i] === quote ? -1 : i + (cp > 0xffff ? 2 : 1);
}

const atom = /[^\s,(){}\[\]'"<>]+/y;
function termEnd(s: string, i: number): number {
  const token = at(printedLiteral, s, i) ?? at(atom, s, i);
  if (token) i += token[0].length;
  else if (!Object.hasOwn(closing, s[i])) return -1;
  while (Object.hasOwn(closing, s[i])) {
    i = groupEnd(s, i);
    if (i < 0) break;
  }
  return i;
}

function fits(reference: string, actual: string, pattern: Hole[]): boolean {
  let a = 0;
  let b = 0;
  for (const h of pattern) {
    const fixed = reference.slice(a, h.start);
    if (!actual.startsWith(fixed, b)) return false;
    b += fixed.length;
    // The literal's opening quote is in the fixed text, not necessarily next to the hole.
    b = h.kind === "term" ? termEnd(actual, b) : characterEnd(actual, b, h.quote);
    if (b < 0) return false;
    a = h.end;
  }
  return actual.slice(b) === reference.slice(a);
}

export function unreducedF32(s: string): boolean {
  return holes(s).some((h) => h.kind === "term");
}

export function compareAnswer(reference: string, actual: string, partial = false): "equal" | "not-character" | "not-run" | "diff" {
  const pattern = holes(reference).filter((h) => partial || h.kind === "character");
  if (!partial && reference === actual) return "equal";
  const error = actual.startsWith("<lisp: ");
  if (!partial && error && pattern.length && actual.includes("is not of type") && actual.includes("(MOD 1114112)")) return "not-character";
  if (error || !pattern.length || !fits(reference, actual, pattern)) return "diff";
  return partial ? "not-run" : "not-character";
}

export type Limit = "cap" | "stack" | "heap" | "timeout";
export function lispLimit(s: string): Limit | "error" | null {
  if (!s.startsWith("<lisp: ")) return null;
  if (s === "<lisp: timeout>") return "timeout";
  if (s.includes("a Nat past the largest immediate")) return "cap";
  if (/control stack exhausted/i.test(s)) return "stack";
  if (/heap[- ]exhausted/i.test(s) || s.includes("more than this Lisp can allocate")) return "heap";
  return "error";
}

type Witness = { answer: string | null; actual: string; built?: boolean; why: string };

export async function decideAnswer(
  bend: string | null, lisp: string, native: boolean,
  retry: (usingWitness: boolean) => Promise<string | null>,
  witness: (actual: string, interpreterHasValue: boolean) => Promise<Witness>,
) {
  const partial = !native && bend !== null && unreducedF32(bend);
  const complete = bend !== null && !partial;
  let actual = lisp;
  let usedWitness = false;
  let reference = bend;
  const result = <K extends string>(kind: K, why = "", limit?: Limit) => ({ kind, reference, actual, why, limit, usedWitness, complete });
  let k = lispLimit(actual);
  if (complete && k === "timeout") {
    actual = (await retry(false)) ?? actual;
    k = lispLimit(actual);
  }
  if (bend === null && k === "error") return result("blind");
  if (!native && (!complete || (k !== null && k !== "error" && !holes(bend).some((h) => h.kind === "character")))) {
    const w = await witness(actual, complete);
    if (w.built === false) return result("unbuilt");
    reference = w.answer;
    if (reference !== null) actual = w.actual;
    usedWitness = true;
    if (reference === null && complete && k !== null && k !== "error") return result("limit", w.why, k);
    if (reference !== null && !complete && k === "timeout") actual = (await retry(true)) ?? actual;
    k = lispLimit(actual);
  }
  if (reference === null) {
    reference = bend;
    return result(partial ? compareAnswer(bend, actual, true) : "not-run");
  }
  const kind = compareAnswer(reference, actual);
  if (kind !== "diff" || !usedWitness) return result(kind);
  return result(k !== null && k !== "error" ? "lost" : "wrong");
}
