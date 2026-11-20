# P on the value phase: the slices

P is the family that changes how a def takes its parameters and gives its result: a product
taken apart (`src/pass/products.ts`), a string as a cursor (`src/pass/cursor.ts`), or a result
as several values. The
design is docs/pass-pipeline-rfc.md with docs/pass-pipeline-review.md; the worked examples are
docs/pass-pipeline-walkthrough.md. This file says in what order the work is done and how each
slice is judged.

Order of the pipeline: values → rebuild → strictness → **P** (products, then cursors) →
strictness again for the twins → inline → lower and print → loops (R) → text reuse → text build.

## Slices

| # | What | Output of the image | Judged by |
|---|---|---|---|
| P0 | What the IR lacks, where it can be added and tested alone: `Values`/`BindValues` in the value phase and their lowering and printing; `Ty` for a backing string and an index; a signature type (src/pass/sig.ts: per parameter a value, a product of parts, a cursor; the result also a suffix of a parameter) with the twin's DefId and Lisp name a function of it, the names the text passes give. Done. Moved to where each is first used: the cursor operations (P3), a loop group copied whole (P2), `Frames.r` as several variables (P4) | Same | gate (same forms), unit tests. The lowering of a value-phase `Values`/`BindValues` has no test until P2 lowers a twin |
| P1 | The normalizer (src/pass/normal.ts), for a twin's body only: a Match on a product (a struct record, a pair) made of values at hand is its arm; an alias Let of a value at hand is its body over it; a Let nothing reads, of a value at hand or a product of such, goes. None where just a possibly-lazy parameter would be left. Done. It runs on no def yet: two reviews found the rules unsound in general (a String's constructor does not give back its argument; an argument that becomes a bare parameter is read on fewer paths), and on every def of the image it removed two alias bindings | Same | unit tests, each rule mutated; reviewed again with P2, in use |
| P2 | The engine and the product analysis, in shadow: P runs, its twins are validated, the signatures it chose are written to the report, and the defs are thrown away. | Same | per def: every signature text pairs chose ($sN, $mv names) is chosen, or the difference has a line of why |
| P3 | The cursor analysis on the same engine, in shadow | Same | the same against the $cur twins and tools/score/defs-keep.tsv (46 defs) |
| P4 | Cutover: P's defs are lowered; loops takes results of several values; the printer writes the cursor operations and loop variable types from `Ty` | Changes | test.sh; defs-keep; scoreboard (answers, allocation, time); pass counts of text reuse and build not lower; review |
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

## What happened at the cutover of the products (P4, first half)

The product analysis was cut over before the cursor analysis existed on the IR, against
"Shadow before cutover" above. It held: the text peel and cursor passes read the printed twins
of src/pass/products.ts as they read text pairs' twins, and tools/score/defs-keep.tsv fails
only where a def is now an entry that calls its twin (the conditions of those lines change).

- A loop of several defs keeps its parameters whole (text pairs took its slots apart). In
  host-app's image that is two defuns of Base. The engine would need a twin of the whole loop.
- A twin's round that makes one more product goes on in the twin that takes that apart too
  (`$dfas$s17` to `$dfas$s4_17`). Without it, a loop entered through a twin never takes apart
  what its rounds make: regex's find was 1.7 times slower on one pattern.
- A lazy parameter that no call passes a thunk is taken apart as a strict one is.
- A choice (Bool.pick) at the end of a twin that gives several values gives them at each end.
- A frame loop gives several values (Frames.rs); a buffer loop does not.
- A twin is declared inline by the weight of its body, as a def is; in a unit of very many
  defs a twin referred to once is not.

## What happened at the cutover of the cursors (P3 and the second half of P4)

There was no shadow run of the cursor analysis. It was written behind a switch, the image was
emitted both ways and compared def by def (slices a step, spans, thunks), and the switch and
the text passes were deleted after three reviews. Against the text passes over host-app's
image: 10 defs stop making a slice a step, none starts; times the same, toml allocates 2.8%
less.

- A def that walks a string is an entry and a worker: the entry takes the string apart once and
  calls the twin, which is the loop. tools/score/defs-keep.tsv says so with `loop:` conditions.
- A def that only reads a string keeps its body; a caller that holds a cursor calls its twin.
- A twin whose every end is a rest of one cursor parameter, or "", gives the index (`$suf`).
- A call or a Jump that needs a cursor of a string it holds whole takes it apart there (the text
  pass refused the def). What stands before it in the call, and can fail, is bound first.
- A function value or a thunk that reads a cursor gets a slice made where it is made.
- Refused: a Jump whose argument for a lazy parameter reads that parameter, before a string
  taken apart at that Jump; a parameter that makes the walkers come back to a state they had.

## P5

- Done: a twin is declared inline by the weight of its body.
- Not done: "entry takes apart, worker runs" for a strict product parameter. The product pass
  keeps the original def and makes twins on demand; only the cursor pass makes an entry.
- Not done: a def that returns a value and a rest of a string in a pair gives the rest as a slice.
