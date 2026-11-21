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
- An argument computed in the round (the own-Jump rule) is not a read: the source does not
  make it.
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

## Not done

- The own-Jump rule is not sound, and was not before: an argument computed in the round is
  computed whether or not the source needs it, with no check that it is cheap and total, and
  it reads the parameter, which may hold the caller's thunk. A review's input: go(n, k, acc)
  with arms `0: k` and `1+p: go(p, 0, Nat.add(acc, k))`, called with a k that overflows;
  Bend returns 0, the Lisp signals. What to do is not decided.
  - Two programs that show it (Bend's answer, then the Lisp's): the argument itself fails,
    `late_k(1n, pow2(60n))` with test/fixtures/lazy.bend's defs: 0n, "a Nat past the largest
    immediate"; the argument is total and reads a thunk of the caller's that fails,
    `cnt.go(n, i) = match n: 0n: 7; 1n+p: cnt.go(p, i + 1)` called as `cnt.go(3n, big(60n))`
    where big matches on pow2(k): 7, the same signal.
  - In host-app's image the emitted defs have 17 such arguments in 7 files: 4 are cheap and total
    but for the read of their own parameter (U32.log2.go n, tree.walk skip, put.go v, find.go i),
    13 are not. (An earlier count of 57 was of calls of the lowering, most of them for bodies
    whose parameter ends as one that holds no thunk.)
  - Tried, not kept: the argument computed in the round only where the parameter holds a value
    and the argument is cheap and total but for that read, a thunk otherwise. Both programs
    then give Bend's answer; the fixtures agree with Bend; on tools/image-bench the times are
    the same (median 1.00) and three workloads allocate up to 1% more. But a thunk each round
    wraps the last: forcing the end of 100,000 rounds exhausts SBCL's default control stack
    (30,000 still pass), where today's rule runs ten million.
  - A way that is sound and keeps the stack: where the argument always reads the parameter, a
    thunk that names the thunk it follows, forced from the oldest on in a loop, not by
    recursion. Not written.
- The rule starts only once the parameter may hold a thunk, and the first thing that makes
  it one is that same argument, as a thunk, in the round before (test/fixtures/lazy.bend,
  late_k.go's acc). So such a parameter is read through bforce though only values reach it.
