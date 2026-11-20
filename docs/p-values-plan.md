# P on the value phase: the slices

P is the family that changes how a def takes its parameters and gives its result: a product
taken apart (text pass `src/opt/pairs.ts`), a string as a cursor (`src/opt/cursor.ts`, the
peel in `src/opt/frames.ts`, `src/opt/string-peel.ts`), a result as several values. The
design is docs/pass-pipeline-rfc.md with docs/pass-pipeline-review.md; the worked examples are
docs/pass-pipeline-walkthrough.md. This file says in what order the work is done and how each
slice is judged.

Order of the pipeline after the cutover: values → rebuild → strictness → **P** → strictness
again for the twins → inline → lower → loops (R) → text reuse → text build → print.

## Slices

| # | What | Output of the image | Judged by |
|---|---|---|---|
| P0 | What the IR lacks, where it can be added and tested alone: `Values`/`BindValues` in the value phase and their lowering and printing; `Ty` for a backing string and an index; a signature type (src/pass/sig.ts: per parameter a value, a product of parts, a cursor; the result also a suffix of a parameter) with the twin's DefId and Lisp name a function of it, the names the text passes give. Done. Moved to where each is first used: the cursor operations (P3), a loop group copied whole (P2), `Frames.r` as several variables (P4) | Same | gate (same forms), unit tests. The lowering of a value-phase `Values`/`BindValues` has no test until P2 lowers a twin |
| P1 | The normalizer (src/pass/normal.ts), for a twin's body only: a Match on a product (a struct record, a pair) made of values at hand is its arm; an alias Let of a value at hand is its body over it; a Let nothing reads, of a value at hand or a product of such, goes. None where just a possibly-lazy parameter would be left. Done. It runs on no def yet: two reviews found the rules unsound in general (a String's constructor does not give back its argument; an argument that becomes a bare parameter is read on fewer paths), and on every def of the image it removed two alias bindings | Same | unit tests, each rule mutated; reviewed again with P2, in use |
| P2 | The engine and the product analysis, in shadow: P runs, its twins are validated, the signatures it chose are written to the report, and the defs are thrown away. Text pairs still makes the output | Same | per def: every signature text pairs chose ($sN, $mv names) is chosen, or the difference has a line of why |
| P3 | The cursor analysis on the same engine, in shadow | Same | the same against the $cur twins and tools/score/defs-keep.tsv (46 defs) |
| P4 | Cutover: P's defs are lowered; loops takes results of several values; the printer writes the cursor operations and loop variable types from `Ty`; pairs.ts, cursor.ts, string-peel.ts and the peel of frames.ts are deleted | Changes | test.sh; defs-keep; scoreboard (answers, allocation, time); pass counts of text reuse and build not lower; review |
| P5 | After: twins go through the inline decision by weight; "entry takes apart, worker runs" for a strict product parameter, so the original body is not kept twice | Changes | scoreboard, fasl size |

## Decided here

- **Shadow before cutover** (P2, P3): pairs and the peel cannot be replaced one at a time, since
  the one left as text would have to read the other's output. So both analyses are finished and
  compared with the text passes' decisions before either text pass goes.
- **The cutover keeps the original def's body** as text pairs does; "entry and worker" is P5.
  One thing changes at a time, and P4 stays comparable with the text passes def by def.
- **Strictness, P, strictness once each**, no iteration (walkthrough).
- **Text reuse and build stay** after P4 and read printed IR: P4 must print several values and
  the writes of a loop's slots in the shapes they recognise today. Their applied counts are
  part of P4's gate.
- **Reviews**: P1 (it changes output), the engine at the end of P2, and P4.

## Risks

- P4 is one large change by construction. The shadow reports are what keeps it small in risk:
  by then every decision has been compared.
- A signature text pairs reaches by running after the loops pass (a loop's slots written by
  psetf) may have no counterpart before lowering. P2's comparison is where that shows; the
  fallback is the review's: both families in the machine phase, R first.
