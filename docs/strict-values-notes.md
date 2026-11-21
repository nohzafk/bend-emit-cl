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
SBCL's default control stack. So the thunk has two things an argument's thunk elsewhere has not
(Round, ir/node.ts; lower/to-machine.ts, lazyArg):

- chain: where the argument always reads the parameter (`always`), it follows what the
  parameter holds (`make-bchain`). `bforce` of one goes down the chain to the first that is no
  such thunk and computes back up in a loop, each body given the value before it under the
  parameter's name. A million rounds are forced on the stack SBCL starts with; each round
  still costs a thunk on the heap until it is forced.
- now: where the argument is cheap and total once the parameter holds a value (`cheap`, with
  the parameter taken as one that holds no thunk), a round that finds a value there
  (`bthunk-p`) computes it and makes no thunk.

An argument that reads the parameter on some paths only is a thunk of its own: it cannot
follow the one before, which the source may not force. Forcing many of those is still one
frame each.

In host-app's image the emitted defs have 17 such arguments in 7 files: 13 follow the last,
4 do not (3 of them in bytes, 1 in U32.log2.go), 4 have a value to compute in the round.
Against the rule before, on tools/image-bench: every answer the same; times the same (median
1.00 to 1.01 over three runs, single rows 0.93 to 1.17 either way); the two regex batches
allocate 1.3% and 0.4% more, toml 1.3% more, the rest the same; the fasls 0.7% more (bforce is
inline, and has one more branch).
