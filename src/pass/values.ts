// ---- Passes on the Value Phase ----
// A pass takes the value-phase body of a def and gives the body it becomes: the same value on
// every input, by the pass's own argument. It reads the unit and the def's head and writes
// neither; it keeps the forms the validator checks, and what a node says beside its parts. A
// pass here runs once on each def, when its body is first lowered, before any parameter's mode
// is known: it may not ask which parameters are lazy. docs/pass-pipeline-rfc.md, section 3.3.
import { report, reportLocal } from "../report.ts";
import type { Def, Node, Unit, Var } from "../ir/node.ts";
import { normal } from "./normal.ts";
import { rebuild } from "./rebuild.ts";

export interface PassCx {
  u: Unit;
  /** A line of --report about the def: "applied, <detail>" or "declined: <condition>". */
  say: (text: string) => void;
  /** A variable as a report names it. */
  name: (v: Var) => string;
}
export type ValuePass = (cx: PassCx, d: Def, body: Node) => Node;

// In the order they run. The name is the pass's in --report.
export const VALUE_PASSES: [string, ValuePass][] = [
  ["rebuild", rebuild],
  ["normal", (cx, d, body) => normal(cx.u, d.params.map((p) => p.v), body)],
];

export type PassNote = { pass: string; text: string };

/** The body after every pass, and what each said of the def. */
export function valuePasses(u: Unit, d: Def, body: Node, notes: PassNote[]): Node {
  for (const [pass, run] of VALUE_PASSES) {
    // a parameter's hint is its Lisp name, another variable's its Bend name: reportLocal gives the Bend name of both
    body = run({ u, say: (text) => notes.push({ pass, text }), name: (v) => reportLocal(v.hint) }, d, body);
  }
  return body;
}

/** The notes of the defs, in that order, as lines of the report: each under its def's Lisp name. */
export function reportNotes(defs: [string, PassNote[] | undefined][]): void {
  for (const [fn, notes] of defs) for (const n of notes ?? []) report(n.pass, fn, n.text);
}
