# Strictness on the value phase: working notes

These notes are about lazy parameters, which the emitter has only under `BEND_EMIT_BY_NEED=1`.
By default every parameter is a value (docs/techniques.md, "When a Value Is Computed").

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

## What is computed where it is written

The value the Lisp gives is the value Bend defines: live Bend code is pure and has to end, so the order things
are computed in changes no value (an `@unsafe` def is outside this). What the order decides is whether a limit is
met on the way: the Nat cap, the stack, the heap. A parameter a def does not read on every path is computed by
need. These are computed where they are written, read or not:

- the initializer of a binding;
- a field of a constructor;
- an argument of a function value;
- an operand of a built-in operation, but for the second of and/or, the two sides of a choice, and the second
  of `Nat.sub`, `Nat.mul`, `Nat.min` after a first of `0n` (below);
- at a Jump to the def's own arm, an argument that reads the lazy parameter it is for (the own-Jump rule), or a
  variable a match took out of it (the state rule, below).

So where `bend file.bend`, which computes by need and has no Nat cap, gives an answer, the Lisp may stop at a
limit. Bend's native compiler (`bend file.bend -o x`, 2.0.40) computes each of these and every parameter too, and
has the same Nat cap with the same message. test/fixtures/boundary.bend has a def for each of the first three and
for the last: 7n from the runner for every k; from the native binary and from the Lisp, 7n while 2^k is under
the cap and the signal past it.

The own-Jump rule is there for the stack and the heap: a thunk made each round wraps the last round's.

- Two programs where the runner and the Lisp differ by it (the runner's answer, then the Lisp's): the argument
  itself fails, `late_k(1n, pow2(60n))` with test/fixtures/lazy.bend's defs: 0n, "a Nat past the largest
  immediate"; the argument is total and reads a thunk of the caller's that fails,
  `cnt.go(n, i) = match n: 0n: 7; 1n+p: cnt.go(p, i + 1)` called as `cnt.go(3n, big(60n))` where big matches on
  pow2(k): 7, the same signal. The native binary signals for both.
- In host-app's image the emitted defs have 17 such arguments in 7 files: 4 are cheap and total but for the read
  of their own parameter (U32.log2.go n, tree.walk skip, put.go v, find.go i), 13 are not.
- Tried, not kept: a thunk where the parameter holds one or the argument is not cheap and total. The two programs
  give the runner's answer, but forcing the end of 100,000 rounds exhausts SBCL's default control stack (30,000
  still pass), where the rule runs ten million.
- Tried, not kept: a thunk that names the thunks it follows, forced from the oldest on from a list, not by
  recursion. The two programs give the runner's answer and a million rounds pass on the default stack. But an
  accumulator whose next value may fail (a Nat addition) keeps a thunk for every round until it is read: ten
  million rounds exhaust the default heap, where the rule and the native binary run in constant space. It put a
  second kind of thunk into `bforce`, which is inline. It exchanged one limit for another, and the exactness it
  bought ends at the next binding or field.
- The rule reaches an argument that reads another lazy parameter of the loop when that parameter's value is made,
  any number of rounds back, from the one the argument is for (`roundVars`; lazy.bend's round_y, where each of
  two accumulators is the other's count, and round_w, a ring of three with one passed on as it is). Kept a thunk,
  each round's would read the thunk of a round before, and the end of a million rounds exhausted the default
  stack, where Bend's native binary gives the value. An argument that reads a parameter nothing of which comes
  back to its own stays a thunk (round_v): it is on a value a round computed.
  host-app's image has no such ring, and its output is the same with the wider rule.
- The rule reaches an argument that passes the accumulator on, as it is, to a lazy parameter of a call
  (`go(p, keep(acc, 2n))`, lazy.bend's round_z): naming the parameter is enough. Kept a thunk when the call
  reads it, each round's thunk held the last, and the end of a million rounds exhausted the default stack, where
  Bend's native binary computes the call every round and gives the value. The price: the call runs every round
  also where nothing reads its value (eager.bend's acc_lp and acc_main ran no `deep(m)` before and run it now),
  which is what the boundary already says of an accumulator's next value.
  One effect reaches past the jump: a parameter every round now gives a value may hold no thunk any more, and an
  argument that reads it at an ordinary call can then be cheap and total, so it is computed before that call
  (`beager`) where it was a thunk. That is the cheap rule's doing, on a value that cannot fail.
  A loop of several defs (only `@unsafe` defs and Base make one: Bend allows no mutual recursion) has no
  such rule for a Jump from one def to another. Where one def comes to run such a loop alone (pass/merge.ts),
  the jumps are its own, and the rule holds for them: what one def passed another each round is then the
  round's accumulator. An argument that was a thunk nobody forced is computed (boundary.bend's
  in_round_of_two: 7n before, the Nat cap now, as Bend's native binary), and one read after a million
  rounds no longer exhausts the stack (merge.bend's late: the default stack before, 999999n now). In the
  image this is Base's Nat.read.go and U32.show.go, a thunk a round before.
  The same of a def that comes to call itself at the end of a path because a helper's body took its call's
  place (pass/sink.ts): it is a loop from then on, and what it passes itself is the round's accumulator
  (boundary.bend's in_round_of_sunk: 7n with BEND_EMIT_SINK=0, the Nat cap with the pass, as Bend's native
  binary).
  A def of the old loop that no longer runs it is called, not jumped to, and takes its arguments as any
  call does: one that is cheap and total is computed before the call.
- The state rule: an argument at the def's own Jump that reads a variable which a match on the parameter it is
  for bound, a field or a field of a field (`Round.parts`), is computed in the round too. Such a parameter is a
  state the loop carries: bend-kit's json parser is `runb(fuel, r, ...)`, where the arm for no fuel left does
  not read `r` and every other arm takes `r` apart and jumps with a new one made from the pieces. No thunk
  wraps another here, since the round has read the parameter before it makes the next; the rule is there for
  the cost. Kept lazy, every round made a thunk, a closure and the boxed state, and the next round forced it:
  69% of what parsing 1.36 MB allocated (bench/text, json `parse.bytes`: 108.9 MB and 17.4 ms before, 35.6 MB
  and 10.7 ms with the rule). With the rule the parameter holds no thunk unless a caller passes one, so it is
  typed and, where it is a pair, taken as its components.
  The price is the boundary's: a next state that no round reads, because the loop ends or a round writes the
  parameter again first, is computed all the same (boundary.bend's in_round_of_fields: 7n from the runner; the
  Nat cap from the Lisp, as from Bend's native binary). Each one is computed in a round that read the
  parameter, since only such a round has a piece of it.
  A piece of another lazy parameter does not count, on a ring with this one or not: the round has not read
  this parameter, and a thunk that holds a field holds a value, not the thunk of a round before, so neither
  rule has a reason. Such an argument stays a thunk (boundary.bend's by_need_of_other: 7n from the Lisp too,
  where the next state is made from the other's pieces and overwritten unread).
  This rule does not wait for the parameter to hold a thunk, as the own-Jump rule does (next item): it is
  what keeps it from holding one.
  In host-app's image five defs lose their thunk by it (regex's lex, class.run, first and lits.seek, bytes'
  b64.go).
- The rule starts only once the parameter may hold a thunk, and the first thing that makes it one is that same
  argument, as a thunk, in the round before (lazy.bend, late_k.go's acc). So such a parameter is read through
  bforce though only values reach it.

## An operation that reads more than its definition

`always` asks the operation table whether an operation reads an operand, and the table is the Lisp the emitter
writes for it. Three Base functions give `0n` for a first operand of `0n` without reading the second, while their
Lisp reads both: `Nat.sub`, `Nat.mul`, `Nat.min`. A second operand that fails, or a lazy parameter read only
there, was computed where Bend does not compute it. So a call of one is lowered to a test of the first operand
around the operation (lower/to-values.ts, ZERO_FIRST): `(if (< a 1) 0 (max 0 (- a b)))`. No test where the second
operand is a number; where the first is a number the test is decided there. The image has 18 such tests in 8 files;
times and allocation on tools/image-bench are the same (median 1.00).

The other operations of the table were compared the same way (each Base definition asked with `always`, each
template with `sx_strict`), and no other came out. The comparison does not see a definition that skips an operand
for some values only: `Array.get` on an Array of one element does not read its index in Base, and the Lisp reads
it. That one is left as it is: an operand computed where it is written (above). The F32 operations have no Bend
body to ask.
