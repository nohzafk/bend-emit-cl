import { defForm, printForm, readLisp } from "./def-text.ts";

/** Restore the old spelling of emitted defs without reprinting their bodies. */
export function expandDefbend(text: string): string {
  let expanded = "";
  let from = 0;
  for (const entry of readLisp(text)) {
    const def = defForm(entry.form);
    if (def?.kind !== "defbend") continue;
    // Only options that affect macro expansion are reflected in the defun.
    const { name, lambdaList, ftype, inline, kept, bodyIndex, typed } = def;
    const originStart = text.lastIndexOf("\n", entry.start - 2) + 1;
    const origin = text.startsWith(";; bend: ", originStart) && text[entry.start - 1] === "\n"
      ? text.slice(originStart, entry.start) : "";
    const bodyStart = entry.itemStarts[bodyIndex] ?? entry.end - 1;
    // The old printer left an extra space when the list of result types was empty.
    const signature = printForm(ftype).replace(/ \(values &optional\)\)$/, " (values  &optional))");
    expanded += text.slice(from, entry.start - origin.length);
    expanded += `(declaim (ftype ${signature} ${name}))\n`;
    if (inline) expanded += `(declaim (inline ${name}))\n`;
    expanded += `${origin}(defun ${name} ${printForm(lambdaList)}\n  ${typed ? printForm(typed) + "\n  " : ""}${text.slice(bodyStart, entry.end)}`;
    if (kept) expanded += `\n(declaim (notinline ${name}))`;
    from = entry.end;
  }
  return expanded + text.slice(from);
}
