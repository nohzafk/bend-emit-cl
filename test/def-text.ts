import { defsIn, printForm, type TextDef } from "../src/codegen/def-text.ts";

export { printForm };

// The same fixture text is often queried for several functions in a row.
let lastText: string | undefined;
let lastDefs: TextDef[] = [];
export function defs(text: string): TextDef[] {
  if (text !== lastText) {
    lastDefs = defsIn(text);
    lastText = text;
  }
  return lastDefs;
}

export function findDef(text: string, name: string): TextDef | undefined {
  return defs(text).find((def) => def.name === name);
}

export function requireDef(text: string, name: string): TextDef {
  const def = findDef(text, name);
  if (!def) throw new Error(`missing emitted definition ${name}`);
  return def;
}

export function hasDef(text: string, name: string): boolean {
  return findDef(text, name) !== undefined;
}

export function defText(text: string, name: string): string {
  const { start, end } = requireDef(text, name);
  return text.slice(start, end);
}

export function defBody(text: string, name: string): string {
  const { bodyStart, formEnd } = requireDef(text, name);
  return text.slice(bodyStart, formEnd - 1).trimEnd();
}

/** Text assertions about a def's tokens, independent of its layout. */
export function flatBody(text: string, name: string): string {
  return requireDef(text, name).body.map(printForm).join(" ");
}

export function defFtype(text: string, name: string): string {
  return printForm(requireDef(text, name).ftype);
}

export function defFtypePart(text: string, name: string, part: "params" | "result"): string {
  const { ftype } = requireDef(text, name);
  return Array.isArray(ftype) && ftype[0] === "function" ? printForm(ftype[part === "params" ? 1 : 2]) : "";
}
