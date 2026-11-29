import type { Sx } from "./lisp-forms.ts";

/** The frame-loop forms that the text readers count and scan, in execution form. */
export function frameLoopForm(f: Sx[]): Sx[] {
  const slots = f[1] as Sx[];
  const result = f[2]!;
  const values = Array.isArray(result);
  const results = values ? result : [result];
  const clauses = f.slice(4) as Sx[][];
  const many = clauses.length > 1;
  const pop = ["cl:pop", "$k"];
  const assign = (head: string, vars: Sx[], args: Sx[]): Sx[] => [head, ...vars.flatMap((v, i) => [v, args[i]!])];
  const end = (x: Sx): Sx => {
    if (!Array.isArray(x)) return x;
    switch (x[0]) {
      case "quote":
      case "frame-loop":
      case "tail-loop":
      case "collect-loop":
      case "buffer-loop":
        return x;
      case "again":
        return ["cl:progn", assign("cl:psetq", slots, x.slice(1)), ["cl:go", ":loop"]];
      case "save": {
        const saved = (many ? x[2] : x[1]) as Sx[];
        const pushed = many ? [...saved, x[1]!] : saved.length ? saved : ["nil"];
        return ["cl:progn", ...pushed.map((v) => ["cl:push", v, "$k"])];
      }
      case "yield":
        return ["cl:progn", assign(values ? "cl:psetq" : "cl:setq", results, x.slice(1)), ["cl:go", ":unwind"]];
      case "yield-values":
        return ["cl:progn", ["cl:multiple-value-setq", results, x[1]!], ["cl:go", ":unwind"]];
      case "cl:progn":
        return [
          "cl:progn",
          ...x.slice(1).flatMap((y) => {
            const form = end(y);
            return Array.isArray(y) && (y[0] === "again" || y[0] === "save") ? (form as Sx[]).slice(1) : [form];
          }),
        ];
      default:
        return x.map(end);
    }
  };
  const resume = (clause: Sx[]): Sx => {
    const saved = clause[1] as Sx[];
    const form = end(clause[2]!);
    if (saved.length === 0) return many ? form : ["cl:progn", pop, form];
    return ["let*", [...saved].reverse().map((v) => (Array.isArray(v) ? [v[0]!, ["the", v[1]!, pop]] : [v, pop])), form];
  };
  return [
    "cl:prog",
    [["$k", "nil"], ...results.map((v) => [v, "nil"])],
    ":loop",
    end(f[3]!),
    ":unwind",
    ["cl:when", ["cl:null", "$k"], ["cl:return", values ? ["values", ...results] : result]],
    many ? ["cl:case", pop, ...clauses.map((cl, i) => [i === clauses.length - 1 ? "cl:t" : String(i), resume(cl)])] : resume(clauses[0]!),
  ];
}
