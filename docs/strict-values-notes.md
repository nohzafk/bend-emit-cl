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
- `settle(defs, ops, maxRounds)`: first which parameters are lazy, which depends on nothing
  else; then, in rounds, each def's steps (anew each round) and which parameters are passed a
  thunk (kept). `emitCl` makes every def's value-phase body first (`valuesOf`), settles, and
  only then lowers; the lowering's `lazyArg` asks `argKind` of the settled tables. The defs
  are still emitted in rounds, now only until `SINGLE_CALL` stops changing.
- A def sees the steps only of defs given before it (`stepsSeen`), in the analysis and in the
  lowering: a def never counts its own steps, and a call that would go round is never
  computed early. Without this a def that calls itself in an argument nobody reads made the
  rounds go on for ever.
- At a Jump to the def's own arm, an argument that reads the lazy parameter it is for is not a
  read of anything: it is a thunk (see The round's thunk).
- What an operation or constructor does alone (which arguments its form always evaluates,
  whether it is cheap, its steps; whether a constructor's test and field reads are cheap) is
  asked through `StrictOps`. The real one reads the printer's tables: the operation's Lisp
  form over placeholders, asked with `sx_strict` and `cheapSx`. So the list of cheap Lisp
  operations stays in lower/emit.ts, and the tests give their own.
- A def the file emits as a signal only (`DUP_STUBS`) and that is in no loop, or that is not
  emitted at all (an intrinsic), is not analysed: its parameters stay strict. A signal in a
  loop is lowered as an arm of the loop's other defs, so it is analysed.
- F32.read is no form of the printer's tables; strict-ops.ts says it reads its string and is
  not cheap.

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

## The round's thunk

At a Jump to the def's own arm, an argument for a lazy parameter that may hold a thunk, which
reads that parameter (`acc + k` for acc). The source computes it only where the parameter is
read after the round, so it is a thunk. Until this was so it was computed in every round, and
two programs gave another answer than Bend's (both are in test/fixtures/lazy.bend now):

- the argument itself fails: `late_k.go(Succ{n}, pow2(60n), 0n)` (round_k) adds k, which
  overflows, to an accumulator nobody reads. Bend: 0n. The Lisp signalled.
- the argument is total and reads a thunk of the caller's that fails: `round_i.go(n, big(60n))`
  counts in a parameter nobody reads. Bend: 7. The Lisp signalled.

A thunk each round wraps the last one, and forcing the end of 100,000 rounds that way exhausts
SBCL's default control stack. So a thunk made at a Jump to the def's own arm, whose body reads
variables that may hold a thunk, has two things another argument's thunk has not (Round,
ir/node.ts; lower/to-machine.ts, lazyArg):

- after: it follows what the variables it always reads (`always`) hold (`make-bchain`).
  `bforce` of one keeps the thunks still to do in a list: one that follows another such thunk
  not yet run waits behind it, and each body is given the values of those it follows under the
  variables' names. A million rounds are forced on the stack SBCL starts with, also where two
  accumulators are each made from the other (round_x, round_y); each round still costs a thunk
  on the heap until it is forced.
- now: where the argument is cheap and total once the variables it reads hold values (`cheap`,
  with those taken as holding no thunk), a round that finds a value in each (`bthunk-p`)
  computes it and makes no thunk.

An argument that reads such a variable on some paths only does not follow what it holds, which
the source may not force. Forcing many of those is still one frame each.

In host-app's image the emitted defs have 15 thunks that follow others and 5 values to compute
in the round, in 7 files. Against the rule before, on tools/image-bench: every answer the same;
times the same (median 1.00 to 1.01 over three runs of the first form, single rows 0.93 to 1.17
either way); the two regex batches allocate 1.5% and 0.5% more, toml 1.6% more, the rest the
same; the fasls 0.7% more (bforce is inline, and has one more branch).

## An operation that reads more than its definition

`always` asks the operation table whether an operation reads an operand, and the table is the Lisp the emitter
writes for it. Three Base functions give `0n` for a first operand of `0n` without reading the second, while their
Lisp reads both: `Nat.sub`, `Nat.mul`, `Nat.min`. A second operand that fails, or a lazy parameter read only
there, was computed where Bend does not compute it. So a call of one is lowered to a test of the first operand
around the operation (lower/to-values.ts, ZERO_FIRST): `(if (< a 1) 0 (max 0 (- a b)))`. No test where the second
operand is a number; where the first is a number the test is decided there. The image has 18 such tests in 8 files;
times and allocation on tools/image-bench are the same (median 1.00).

The other operations of the table were compared the same way (each Base definition asked with `always`, each
template with `sx_strict`): no other reads an operand its definition skips. The F32 operations have no Bend
body to ask.
