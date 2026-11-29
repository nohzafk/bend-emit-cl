// Compare printed Bend values; a non-scalar character escape in the reference may stand for one
// character of the Lisp answer, and nothing else may differ.
export const printedLiteral = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/sy;
const escape = /\\u\{([\da-f]+)\}|\\./isy;

type Hole = { start: number; end: number; quote: string; cp: number };

function at(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(s);
}

// the non-scalar character escapes of a printed value
function holes(s: string): Hole[] {
  const out: Hole[] = [];
  for (let i = 0; i < s.length; ) {
    const text = at(printedLiteral, s, i);
    if (!text) {
      i++;
      continue;
    }
    const end = i + text[0].length;
    for (i++; i < end - 1; ) {
      const e = at(escape, s, i);
      if (!e) {
        i++;
        continue;
      }
      const cp = e[1] ? parseInt(e[1], 16) : 0;
      if (cp > 0x10ffff || (0xd800 <= cp && cp <= 0xdfff)) out.push({ start: i, end: i + e[0].length, quote: text[0][0], cp });
      i += e[0].length;
    }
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

function fits(reference: string, actual: string, pattern: Hole[]): boolean {
  let a = 0;
  let b = 0;
  for (const h of pattern) {
    const fixed = reference.slice(a, h.start);
    if (!actual.startsWith(fixed, b)) return false;
    b += fixed.length;
    // The literal's opening quote is in the fixed text, not necessarily next to the hole.
    const from = b;
    b = characterEnd(actual, b, h.quote);
    if (b < 0) return false;
    // what stands for the escape is a character: another code that is none is another value
    const e = actual[from] === "\\" ? at(escape, actual, from) : null;
    const cp = e?.[1] ? parseInt(e[1], 16) : e ? 0 : actual.codePointAt(from)!;
    if ((cp > 0x10ffff || (0xd800 <= cp && cp <= 0xdfff)) && cp !== h.cp) return false;
    a = h.end;
  }
  return actual.slice(b) === reference.slice(a);
}

export function compareAnswer(reference: string, actual: string): "equal" | "not-character" | "diff" {
  if (reference === actual) return "equal";
  const pattern = holes(reference);
  const error = actual.startsWith("<lisp: ");
  // the Lisp refused a code the reference printed as a character
  const refused = error && actual.includes("(MOD 1114112)") ? /The value\s+(\d+)\s+is not of type/.exec(actual) : null;
  if (refused && pattern.some((h) => h.cp === Number(refused[1]))) return "not-character";
  if (error || !pattern.length || !fits(reference, actual, pattern)) return "diff";
  return "not-character";
}

export const NOT_ASKED = "<not asked>";

export type Limit = "cap" | "stack" | "heap" | "timeout";
export function lispLimit(s: string): Limit | "error" | null {
  if (!s.startsWith("<lisp: ")) return null;
  if (s === "<lisp: timeout>") return "timeout";
  if (s.includes("a Nat past the largest immediate")) return "cap";
  if (/control stack exhausted/i.test(s)) return "stack";
  if (/heap[- ]exhausted/i.test(s) || s.includes("more than this Lisp can allocate")) return "heap";
  return "error";
}

// built: false when the reference's build of the case failed
type Witness = { answer: string | null; built?: boolean; why: string };

// One case: the reference's answer (null when its run of the function gave none) against the
// Lisp's. witness asks the reference for the case alone; retry runs the Lisp on the case alone
// with a longer limit, once, when the Lisp timed out where the reference has a value.
export async function decideAnswer(reference: string | null, lisp: string, retry: () => Promise<string | null>, witness: () => Promise<Witness>) {
  let actual = lisp;
  let usedWitness = false;
  const result = <K extends string>(kind: K, why = "", limit?: Limit) => ({ kind, reference, actual, why, limit, usedWitness });
  if (actual === NOT_ASKED || reference === NOT_ASKED) return result("not-run");
  let k = lispLimit(actual);
  if (reference === null) {
    if (k === "error") return result("blind");
    const w = await witness();
    usedWitness = true;
    if (w.answer === NOT_ASKED) {
      reference = w.answer;
      return result("not-run");
    }
    if (w.built === false) return result("unbuilt", w.why);
    if (w.answer === null) return k === null ? result("not-run", w.why) : result("limit", w.why, k);
    reference = w.answer;
  }
  if (k === "timeout") {
    actual = (await retry()) ?? actual;
    k = lispLimit(actual);
  }
  const kind = compareAnswer(reference, actual);
  return kind === "diff" && k !== null && k !== "error" ? result("lost", "", k) : result(kind);
}
