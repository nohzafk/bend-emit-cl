import { CL_OPTIMIZED } from "../codegen/templates.ts";

export const WORDS: Record<string, boolean> = Object.setPrototypeOf(
  { U32: true, F32: true, Nat: true },
  null,
);

// ADTs whose structs and CL types are built into CL_RUNTIME (not emitted).
export const RUNTIME_BUILTINS = new Set(["Sigma", "Cmp", "Word.Nil", "Word.Con"]);

const RUNTIME_ADTS = [
  "Sigma",
  "String",
  "Word.Con",
  "IO.OP",
  "Result",
  "Poll",
  "Maybe",
  "Bool",
  "Unit",
];

export const OWNED = ["IO", ...RUNTIME_ADTS, "Nat", ...Object.keys(CL_OPTIMIZED)];
