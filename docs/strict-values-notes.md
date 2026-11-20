# Strictness on the value phase: working notes

Step 3 of docs/pass-pipeline-rfc.md: the strictness analysis answers from value-phase nodes,
before any def is lowered to the machine phase. The representation passes (P) need its answers
on the value phase.

## What the text version did

Every round lowered every def to the machine phase and asked the printed form: a parameter was
lazy when `sx_strict` of the body's form was false; an argument for a lazy parameter was
computed before the call when `cheapSx` of its lowered form held, counted in Lisp forms; a
parameter some call passed a thunk was marked in that round. The rounds went on until nothing
changed (532 rounds over the image's 164 emits).

## The value-phase version (src/pass/strict.ts, src/pass/strict-ops.ts)

- `always(n, p, cx)`: evaluating n reads p on every path. The rules are in the file's header.
- `cheap(n, budget, cx)`: n is cheap and total, in at most 64 steps. A step is a node, not a
  Lisp form.
- `argKind(a, cx, acc)`: how an argument for a lazy parameter is passed.
- `settle(defs, ops, maxRounds)`: the three tables (lazy, thunked, steps) where they stop
  changing. `emitCl` makes every def's value-phase body first (`valuesOf`), settles, and
  only then lowers; the lowering's `lazyArg` asks `argKind` of the settled tables. The defs
  are still emitted in rounds, now only until `SINGLE_CALL` stops changing (it is decided by
  the length of the printed body).
- What an operation or constructor does alone (which arguments its form always evaluates,
  whether it is cheap, its steps; whether a constructor's test and field reads are cheap) is
  asked through `StrictOps`. The real one reads the printer's tables: the operation's Lisp
  form over placeholders, asked with `sx_strict` and `cheapSx`. So the list of cheap Lisp
  operations stays in lower/emit.ts, and the tests give their own.
- A def the file emits as a signal only (`DUP_STUBS`) or not at all (an intrinsic) is not
  analysed: its parameters stay strict, as before.

## Shadow run over the image (BEND_EMIT_STRICT_SHADOW=<file>, both versions asked, each answer logged)

- `cheap` at the 10,767 arguments the text version decides: the same answer at every one
  (3,820 cheap, 6,947 not). The def costs still came from the text version's `CHEAP_DEFS`.
- `always`: 454,701 answers, 71 differ, all `text=false values=true`, 10 parameters of 6 defs
  (Image.drop.join a b c d, Int.udivmod.go a, U32.divmod.go a, Word.add_comm.go a b,
  skip.lead c, u32.read.go r). One cause: a Match of one arm whose fields nothing reads. The
  printer writes no test for it, so the emitted body does not read the parameter; the value
  phase says a Match reads what it is on.
  Decision: a Match reads what it is on. Those parameters become strict; their callers
  evaluate the argument instead of making a thunk.

## Against the text version, over the image (83 modules)

- 5 files have other forms, 21 forms in all: base 7, int 5, bytes 6, regex 2, toml 1. 29 more
  files have the same forms in another order (the defstructs: a type is marked used when a
  body is made, and the bodies are now all made first).
- Per defun (bench/score-defs.ts): thunks 736 to 734, bforce 1013 to 1012, every other count
  the same; 4 defuns change a count. The cursor list (tools/score/defs-keep.tsv) holds.
- Not listed: which parameters changed mode after the switch (the shadow run's ten are the
  ones known), and which arguments changed kind because a step is now a node.

## Not done

- `sx_strict` and `cheapSx` stay: strict-ops.ts asks them of one operation's form, and the
  text passes use `sx_parse`.
- The reason the report gives for a thunk is the lowering's (`markThunked`), not the analysis's.
- A def of a loop is never cheap to call, and a Match's steps count every arm. Both as before.
