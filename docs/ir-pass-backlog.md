# IR and passes: what is decided to do next, and what a second review suggested

The tables list accepted changes and work that remains.

## Decided: inlining by IR size (before the representation passes)

Done. `decide` chooses inline declarations by the weight of value-phase bodies before machine lowering. `showDef` prints each definition once after the machine passes.

- Weight: a variable, a constant and a binding 0; an operation, a constructor, a field read, a
  function value 1; a call 2; a match 1 for each arm that computes something. SBCL's cost at an
  expansion follows these, not the length of a name.
- Limits: body 24, body with its inline callees 96, a caller that inlines nothing 1800, a body
  compiled for compile time 480. That policy turns off local inlining and full constraint
  propagation. It does not apply to a definition lowered directly from a value-phase loop
  group, but can apply to a plain definition converted to a loop by the loop pass.
- How the limits were chosen. At body 16 the set of inline defs changed least against the
  character limits (198 lost, 178 gained), and regex ran 1.15 to 1.9 times slower after losing inline declarations on four regex helpers. At 24 no workload is slower, a few are faster
  (regex is_match rows 0.80 to 0.95, hash 0.95); the image's fasls are 6.6% larger and compile
  17% longer (toml's module 32% and 67%).
- A twin of the product pass or the cursor pass is weighed and decided as a def is.
- `BEND_EMIT_INLINE_LOG=<file>` appends, per def: name, weight, expansion, inline, held back,
  forward, defs in its loop.

## The review's suggestions

### IR

| # | Suggestion | Ruling |
|---|---|---|
| IR-1 | Give the value-phase nodes real types instead of `any`: pattern fields, `Let` variables, `Make`, calls | Done. On host-app's image 98.5% of the pattern fields, 99% of the variable reads and 99.5% of the calls are typed; what stays `any` is a result that is a type parameter with no type arguments at the call, a `Jump`, `Bool.pick`, and a word row's parts. A `List`'s element type is its last argument (it was read from the first, which is no type). The validator checks that a type fits where the value goes (`tyFits`: a call's arguments and result, a `Let`, a `Make`, a variable's read); a `Char` fits a `U32`. A call the printer declares with its type says so itself (`declared`), not by having a type at all. |
| IR-2 | Represent pattern bindings directly in the value phase: the match reads the parameter, pattern variables carry the source names, the lowering binds a field only where the arm reads it | Done. A field the source does not name has an empty hint. The matched value keeps a variable of its own, on the Match (`Match.self`). A field that is cheap to read is bound where its arm begins, even if only one inner arm reads it. Cell reuse inspects the machine IR for field reads of the parameter. A field that is not cheap to read (half of an Array, a String's tail) is bound in the one inner arm that reads it. |
| IR-3.1 | `Values` and `BindValues` in the value phase | Done, with P. |
| IR-3.2 | `Ty` for a string's backing store and an index (`bend-str`, `fixnum`) | Done, with P (`bstr`, `idx`). |
| IR-3.3 | `Frames.r` as several variables, so a frame loop of a def that returns several values needs no reading of forms | Done (`Frames.rs`); the pair result read from the forms of the holes is gone. |
| IR-3.4 | Use node-based rules for loop recognition | Open. `evaluatesAll` and the string-piece test consult forms from `formOf`. A rule that assumes every primitive evaluates every argument is unsound: `u32_div` can skip its dividend when the divisor is zero. |

### Passes

| # | Suggestion | Ruling |
|---|---|---|
| Pass-1.1 | Parameter demand on value-phase nodes | `always` and `unreadOnSomePath` identify parameters the sink pass can consider for moving computed arguments to their use. |
| Pass-1.2 | Inline cost on value-phase nodes | `decide` weighs value-phase bodies for inlining. |
| Pass-2.1 | A structured signature per twin; the twin's id and Lisp name are functions of it | Done (src/pass/sig.ts). The suffix is unique among the signatures of one def. |
| Pass-2.2 | The normalizer gets "Match of a known constructor" and "alias Let, dead binding"; a twin's body is the def's body with the parameter replaced by a Make, normalized | Done (src/pass/normal.ts), for a twin's body only: two reviews found the rules unsound on a def in general. |
| Pass-2.4 | Product and cursor specialization | Done: the cursor pass runs on original definitions and applicable product twins. |
| Pass-3 | Register a reuse twin as a definition and validate in-place updates | `headTwin` registers the twin. The validator checks the update target and disallows `Fill` inside a lambda; it does not check linear use across the IR. |
| Pass-4.2 | A third loop kind for `cons` contexts (destination passing) | Done for list cells: a def whose result is a List, that gives one value, and whose every frame's hole is a list cell in front of its call of itself (the cell's value free of calls of the def, no rest-of-round frame) is a loop that links the cells forward and keeps no frames (`Loop.cells`). Holes of other constructors are open (see Order from here). |

### SBCL

- The printer does not emit SBCL’s freeze-type declaration. Measure compiler notes, compile time and fasl size for any addition.
- `sb-ext:truly-the` is an unchecked assertion. The printer uses `the` on field reads where `readTy` gives a type that the read itself does not establish; SBCL checks `the` at safety 1. Consider an unchecked assertion only where the IR proves the type, retain `the` with `--debug`, and check conformance at safety 3.
  - In a past measurement on host-app's image, printing `sb-ext:truly-the` in place of `the`: on field reads alone the fasl was 0.6% smaller, and on field and thunk reads together it was 0.85% smaller. The speed 3 compiler notes were the same. In an alternating run of host-app’s image benchmark (29 workloads, least of two rounds) the median time was 1.00 and 0.99 of the checked build; five to seven regex workloads were 4% to 11% faster, two are 3% to 8% slower. What the check guards is a value of the wrong type that a host put into a list or a pair.
  - A tail call whose result SBCL has to check is not a tail call: at safety 1 the value is checked after the call returns. The check comes from a `the` around the call, or around an `if` whose branch is the call, and as much from the caller's own ftype when its result is narrower than the callee's; a callee whose ftype already gives the type needs no check (measured: two defs calling each other 3,000,000 deep exhaust the stack in the first two cases, with the `the` and without it, and do not when both results are `t`). So leaving the `the` off does not give the tail call back; the callee's declared result does. The loop pass looks through `the`, so a def that becomes a loop is not touched by this. On host-app's image, by reading every defun's tail positions through `let`, `if`, `cond`, `case` and `the` (not into a loop's forms): two `the` forms are around a tail call of an emitted def, and fourteen tail calls go to a def whose declared result is written differently from the caller's. Four of the fourteen are to a def whose result is wider (`Maybe.default` twice, the two halves of a pair), and none of those callees reaches its caller again; seven differ only in how one type is written; three have the wider result on the caller, the two that are on a cycle (`$word_adc`) among them. No def of the image loses a tail call it recurses through. A def that ends in a call of a function value is another case, and no reading of the image settles it: the function value may call anything. `pass/tails.ts` handles both: such a def declares no result (see techniques.md, Tail Calls SBCL Keeps).
- Not measured to pay, each within the noise of host-app’s image benchmark (29 workloads, least of two alternating rounds, by rewriting the emitted Lisp): `sb-ext:freeze-type` after each of the image's 1,328 defstructs, median time 0.98 (0.91 to 1.10); the 549 constructor singletons as `sb-ext:define-load-time-global` in place of `defparameter`, median 0.99 (0.93 to 1.03). `sb-ext:defglobal` cannot be used for them: it evaluates its value at compile time, when the constructor of the same file is not defined. A load-time global keeps its value when the file is loaded again; `defparameter` makes a new one.

## Order from here

Done: value-phase parameter demand for sinking, inlining by IR size, typed value-phase nodes, pattern bindings, product and cursor specialization, cell reuse, and the reverse string builder.

1. Add a validator check for linear use.
2. Declarations:
   - Done: the printer emits loop parameter declarations and typed reads from shared loop slots directly from IR.
   - Open: freezing struct types, and unchecked type assertions.
3. Additions: cons loops (done for list cells, Pass-4.2); a rest of a string returned
   in a pair, as an index.
   - Measured before doing them, on host-app's image (241 loops with frames):
     - A rest returned in a pair: of the 753 twins that give several values, 2 make a slice. Nothing to gain.
     - Cons loops (a frame whose hole is one constructor call around the result, which a
       destination in the cell would spare): 29 loops have only `cons` holes, 48 only holes of
       one constructor, 18 some. Their frames, counted at each push in host-app’s image benchmark, are at
       most 1% of what a workload allocates (toml 0.4%, the two regex batches 0.5% and 0.2%,
       wire 1%). Not worth a pass on these workloads. That count stands for these workloads; the
       decision is superseded for list holes by bench/crypto's poly1305: as cell loops, 1 MiB takes 105.5 ms and 785 MB a call where it took
       about 290 ms and 2,096 MB. In the host image (81 modules) 107 defs became cell loops, the
       loop count stayed 543, allocation fell by 1% to 14% on 7 of the 31 benchmark rows and
       rose on none, and times did not move beyond the noise.
     - Where frames are a large share: wire (chat stream, 9,212 events) allocates 1.0 MB, 86% of it
       frames, 71% in loops whose holes are no constructor and 14% in loops that give several
       values; the regex batches 7.5% and 8.7%, most of it in loops with holes of both kinds.
4. Open after the cell loops:
   - Cell loops for holes that are other constructors. A struct slot is read-only unless record
     reuse fills it, so the loop needs writable slots to link into.
   - List fusion. By hand on poly1305 (1 MiB): 298 → 200 ms alone, 2,096 → 1,233 MB; on top of
     the cell loops 106 → 55 ms, 785 → 376 MB. A count of the strict shape "a list built by one
     def and consumed once, element by element, by another" finds 31 sites in the host image and
     205 in BendHub's 549 units.
   - On poly1305 one def rebuilds a list it has just matched.

## Type declarations: where SBCL loses a type

The printer supplies types that SBCL cannot derive from the Lisp forms. The table distinguishes declarations it emits from those still missing.

| Where | Why SBCL loses it | What to print |
|---|---|---|
| List reads (`car`, `cdr`) | A cons holds anything | Done. The `Field` printer wraps the read in `the` when `readTy` supplies a type (for a scalar, list, vector, pair, function or single-constructor record, not a string or a type with several constructors). The same rule applies to `aref`, `svref`, pair accessors and struct slots that do not already declare the read type. On host-app’s image at speed 3: compiler notes 1460 to 257, fasl +0.15%, bench median 1.00 (0.90 to 1.08). |
| Single-arm loop slots and frame-loop results | A function type describes parameters at entry; it does not declare the types of reassigned slots | `showDef` declares non-`t` parameter slots if the arm contains a `Jump`. For a plain loop’s own slots, `showLoop` declares each from its variable’s type. A frame loop's result variables start as nil and its saved variables come off a list, so neither is declared: `showFrameLoop` wraps the read of a result variable in a hole, and of a saved variable taken off the list, in `the` (by `readTy`). On host-app's image that took 9 speed 3 notes away (194 to 185) and moved no time of host-app’s image benchmark. |
| Multi-def loop slots | Different arms can use a slot for different types | Done another way: the slots stay untyped, and each arm's read of a slot is wrapped in `the` (by `readTy`); the defs of such a loop have their `ftype`. It took the speed 3 notes of host-app's `base` from 103 to 40. Slots allotted by position and Lisp type would save the check of each read, once per turn of the loop; they need a first value of each type, which a record type does not have. |
| `nat-chk` | its parameter is `integer` and only the upper bound is tested, so the result may be negative for SBCL | `(the bend-nat n)` in the branch that returns, or the parameter as `(integer 0 *)` |

`freeze-type` and `truly-the` are in the table above (IR/SBCL rows); `truly-the` only where the
validator's type check holds and under `--debug` never.

## Fixed-width integers

- SBCL compiles `(logand #xffffffffffffffff (+ x y))` to one machine instruction, unboxed, when it
  knows the operands are `(unsigned-byte 64)`: its modular arithmetic. A source integer of a fixed
  width should be emitted in that form, with the operand types declared.
- SBCL 2.6.x on x86-64 and ARM64 keeps signed 128-bit integers unboxed in a register pair
  (not for division).
- What it bears on here: bend-kit's W64 is a record of two U32 (hi, lo), and the product pass
  spends twins on keeping it in its parts. A W64 emitted as one `(unsigned-byte 64)` would need
  no parts. That is a change of a type's representation, to decide with the user.
- Measured for that decision (FNV-1a 64 over 16,777,213 bytes, SBCL 2.6.10, fastest of several
  calls; docs/ir-records-w64-values.lisp for the first two rows, a loop of the same step for the rest):

  | W64 as | time | allocated |
  |---|---:|---:|
  | two U32 values, the multiply written out of 16-bit products (what is emitted) | 66.3 ms | 0 |
  | one `(unsigned-byte 64)`, every step inlined into the loop | 16.8 to 18.4 ms | 0 |
  | one `(unsigned-byte 64)`, the step a full call | 107.6 ms | 402,653,184 bytes |
  | two U32 values in and out, a native 64-bit multiply inside; the step a full call | 41.6 ms | 0 |
  | the same, the step inlined | 34.3 ms | 0 |

  A 64-bit word that leaves a function is a bignum above 62 bits: one `(unsigned-byte 64)` is the
  fastest form only where every def on the way is inlined, and slower than what is emitted
  where one is not. Keeping the two U32 values and making the arithmetic defs native has no such
  edge. Either way the emitter has to know a library's defs (word multiplication and six other definitions in bend-kit’s hash core), which it knows today only for types of Base (`CL_OPTIMIZED`), and
  the emitted code of those defs is then not what their laws were proved about.

## bench/score/defs.ts: a condition on one variant

Done. `--check` takes conditions on a def: on every variant, on at least one (`some:`), on the
variants that are loops (`loop:`), or on the variants that walk a string by a cursor (`cur:`, a
`$cur` in the name; it fails when there is none). For eight defs the entry defun is itself
printed as a loop that makes one slice and calls the twin, so `loop:` does not tell it from the
twin; host-app's tools/score/defs-keep.tsv says `cur:loop=1 cur:tail=0 cur:self=0` for them,
which fails when the twin that runs the rounds starts to make a slice a step.

## Cell reuse and @unsafe across modules

Done. For an image, `src/pass/reuse.ts` disables cell reuse for the whole image when any
manifest module reaches an emitted `@unsafe` def, which may use a record twice. Base defs
that no module reaches and intrinsics do not count. `test/image.test.ts` checks that a record
is filled in place until a module reaches `Array.fork`.

## Two fields whose slots get one name

Done. `clSlotSym` names the slot of a field `p`, or of a field named as a symbol of COMMON-LISP,
with `-slot` after it; a field that is such a name with `_slot` after it takes one more `-slot`
(`p_slot` is `p-slot-slot`), so the two get two slots. Two fields of one constructor that still
get one slot name, which is two fields that differ by case, are refused when the structure is
written, with the two fields named. No name of host-app's image changed.

## Whole-program emission: a type only under a function type (done)

A whole-program emission defines the data types under the argument and result types of the
public functions (`reachTy`, src/lower/heads.ts). A function type now keeps its parameter and
its result (`tyOf`), and `reachTy` goes through them: a host builds the argument of a function
it is given back and reads the result of one it passes, so a type that a public signature
names only there (`g: Nat -> K.Only -> Nat`) is defined (test/fixtures/carried_user.bend,
`later`). The validator does not compare the parameter and result of two function types.

## A Nat past 2^48-1 that the program only tests

`nz(pow2(48n))`, where `nz` gives 0 or 1 by whether its argument is zero: `bend file.bend` gives 1, the Lisp
signals in `nat-chk`. The cap is the Nat representation's (README, Scope & Constraints), not a pass's.

## A def that becomes a loop is no maker

Cell reuse takes a maker from the defs that are no loop (`pass/reuse.ts`), and the loop pass runs before it. So
each rule that makes one more def a loop can take the `$r` twin from that def's callers: a caller that handed
its dead record to `$mk$r` calls `$mk` and the record is allocated. The value is the same. A review's example:
`mk` returns a record and calls itself in what a `Bool.pick` tests; once that call leaves a frame, `transfer`,
which calls `mk` with a record it has taken apart, allocates a new record instead of reusing it.

In host-app's image no def lost a twin to the frames rules for a call bound to a name or under a test: reuse is
applied at 8 places and declined at 2 before and after. To keep both, the loop a maker becomes would take the
cell as one more slot and fill it at its ends; not done.

## A loop whose state is a sum type made anew each round (done)

The sums pass keeps the JSON parser's `parse.bytes` loop state as a tag and fields rather than
allocating a record each round. It does not need a jump straight to a known constructor's arm:
helper twins return the tag and fields as multiple values. See [A sum passed as its tag and fields](sum-state-plan.md#result).

## Dispatch on the tag of a split sum

Nothing to do. The match on the tag prints as a chain of `(= tag k)` tests, and SBCL 2.6.10 compiles
such a chain on a word-typed variable to the jump table it makes for `case`: a 12-way function written
both ways has the same machine code and the same time.

## Type declarations for non-word slots of a split sum

A non-word slot has the fields' type when every constructor fills it and with one type. A slot some
constructor leaves empty is typed `t`, since the 0 it then holds is no value of the type; a value of
the type to put there (an empty string for a String) would let it keep the type.

## Sum state in the two sides of a Bool.pick call

The sums pass does not see a loop whose jumps sit in the two sides of a `Bool.pick` call.
Recognize those jumps, too.

## A list gathered back to front and reversed at the end

Not done. Two shapes, counted on the reachable value IR (host image of 81 modules / 549 hub units / the
three bench/text packages):

- A loop's list parameter that every jump only conses onto and every exit reverses, read nowhere else:
  0 / 32 / 0 (21 of the 32 are called with an empty list everywhere). Such a loop could link its cells
  forward as the cells loops do and drop the reverse. 213 more hub loops are near it and cannot change:
  in 146 some exit gives the accumulator back as it is.
- A list in a record's field, consed onto by one def and reversed by another: 3 / 31 / 8 fields. This is
  what the parsers do: json's `after.b` conses onto `OArr.xs` and `OObj.kvs` and `sep.b.close`
  reverses them; toml's `CArr.items`, `St.buf`, `St.parts`; six fields of markdown. To link these
  forward the field would hold the first and the last cell, and no def may read the field between the
  cons and the reverse, which is an analysis across defs. On json `parse.bytes` the reverses are about
  1 MB of 16.8 MB and 5% of the time.

## An `Array<U32>` as a 32-bit array (measured, not done)

Today every array is a `simple-vector`. A hand edit of generated Lisp made the U32 arrays on three
benchmarks' hot paths `(simple-array (unsigned-byte 32) (*))`, alternated twice with the emitted code,
answers the same:

- regex, 20,000 short cases: 268 to 267 ms; 1,255 to 1,168 MB (the DFA transition tables are half the size).
- crypto's hashes on U32 arrays (`sha256.packed`, `blake2b`, `blake2s`, `blake3`): within 1% either way.
  Their time is arithmetic on tagged words and wide calls, not the array reads.
- hash: `xxh32` 6 to 13% faster, `siphash13` 6%, `crc32_short` 4%; the other six rows within 2%.

Doing it means the element type follows an array through tuples, records and every twin (regex's DFA loops
pass a U32 table next to a table of records), a typed path in the runtime's writers, and the arena's
copy-out taking the new arrays. Not worth it for these numbers.

## regex: 20,000 short cases against cl-ppcre (looked at, closed)

274 ms against cl-ppcre's about 205 ms; Bend's native build takes about 720 ms. Each case compiles its
pattern, and building the program is 58% of the time. What is left is the library's own structures: the
first-byte bitmap asks `item.has` for each of 128 bytes of a case-folded or property set; the
instructions go into a persistent binary trie, one new path a put (332 MB of nodes, 183 MB of `Some`
held in them, of 1,449 MB a batch); each run makes a 1,024-entry transition table. Nothing the emitter
decides from the source.

## A call whose arguments are literals (measured, not done)

The comparison tool once wrote every case's arguments as literals in bend's native driver, and one case
ran in 0.005 s there against 17.6 s in the Lisp: clang inlined the whole chain into `main`, the literals
decided the branches, and LLVM's loop deletion removed two loops of 2^32 rounds whose results nothing on
the remaining path read (a loop it keeps when a round can fail). With the same values read at run time
the native build runs the loops too (6.7 s): it has no rule that moves a computation below a branch. The
driver now takes its arguments through a run-time mask.

What the like would be here, and what was counted before it lands (values-phase bodies, three corpora):

| | image | benchmarks | BendHub, distinct |
|---|---:|---:|---:|
| call sites with a literal argument | 2,105 | 6,140 | 22,129 |
| the literal decides a branch of the callee | 227 | 188 | 3,569 |
| of those, the callee neither declared inline nor a `$st` twin | 142 | 103 | 1,485 |
| a decided-away arm holds a call of a loop | 87 | 47 | 485 |
| a call left unread after the folding | 0 | 0 | 0 |
| a binding of a call's result that some arm below does not read, movable, costly, cannot fail | 1 | 3 | 66 |

- Where the callee is declared inline, SBCL folds the dead arm itself; it does not drop an unread call.
- Nothing is left unread after the folding because `sink` has already put each binding in the arm that
  reads it. So the rule would be branch folding only.
- The first decided branch of the case above is five calls down: a rule of one level misses it, and 135
  of the image's 227 sites pass the literal on.
- The largest sites of the benchmarks (regex `bfind` by phase, `dfab` by mode) are state machines: the
  literal is the state of the first round only. Copies made by hand for each literal: median 1.002 over
  40 rows. One function with a label a state and direct jumps between states where the next state is a
  literal: three rows 4% to 8% faster, the rest within noise; that is the next entry.
- Not measured: a callee whose literal is a mode kept for the whole loop (BendHub's template `go` by
  `iter`, the image's `wf.go`).

A fact to use if this is taken up: every Bend call ends (recursion by structure or by fuel), so a pure
call whose result nothing reads can be dropped without a proof of termination; only a call that can
raise (a checked Nat operation, a `Fail`) must stay.

## A jump whose next state is a literal (measured, not done)

In a loop over a split sum, a round that jumps with a literal tag still goes through the dispatch at the
head of the loop. Jumping straight to that state's arm, by hand on regex's `bfind` and `dfab`: 0.96,
0.96 and 0.92 on the three rows that run them most, fasl +0.2%, allocation the same. A round there costs
about 20 ns and the dispatch is a few tag tests; the defs are 7% to 31% of those rows and a few percent
of the batches.

## The comparison tool: waits its count and size rules do not reach

Not done. The tool caps what it draws for a Nat that counts rounds (12) and a U32 that becomes one
through `U32.to_nat` (4096), as a parameter or as a field of a record or tuple argument. On the two
BendHub files measured (`cover.bend`, `f64.bend`) the rule for U32 made 58 more cases comparable and
the one for fields 12. What still runs to a limit there, each at most twice per function:

- a field whose value becomes a size through the result of a call (`Rd.exp`): marks would have to
  follow a def's result;
- a U32 that goes through F32 and a clamp before it is a size (`mask.rect` and its two callers);
- a def with no fuel that does not end on an argument its caller never gives (`depth.for` with a side of 0);
- a size that is already capped and still costly (5 to the power 4096 in `Rd.neg`).

Each further rule reaches one or two functions.

## What the sink pass leaves: branches SBCL deletes, and lambdas it does not open

Not done: SBCL deletes these branches when it compiles, so nothing is left to gain at run time.

The image gives 75 "deleting unreachable code" notes, 35 of them with `BEND_EMIT_SINK=0`. By the
form deleted (7 functions and the two templates were read; the rest is sorted by shape):

- 31: the division and remainder templates (`nat_divmod` in `lower/to-values.ts`, `u32_mod` in
  `lower/intrinsics.ts`) given a literal divisor, whose "divisor is 0" arm is dead. 9 of them
  appear only because sink put the literal there.
- about 15: a callee sink expanded with a selector that is a literal or a known constructor
  (`route/adapt` `result_plan`, `wire/anthropic-messages` `result_entry`, `asst_blks`). `known` in
  `pass/normal.ts` folds a match on a product constructor only, and nothing calls `normal` after
  sink; a fold of these would go there, run on the body sink returns in `emit-cl.ts`.
- about 13: after an expansion the same comparison stands twice and SBCL derives the second
  (the number reader of the toml package). No literal: a fold would need the condition carried
  into the branch.
- about 13: a match whose arms are equal in the source.

Lambdas: one def applies a lambda written at the same place (`plan`'s `schedule`: two curried
applications, and `applied` in `pass/sink.ts` does not look through the Let the first leaves
around the Lam). 9 more are passed to a callee sink would expand but for its limit of 16
expansions in one def (`wf.go` 8, `render.late` 1).

## Monomorphization and specialization on a function argument (measured, not done)

Not done: no workload that is timed can show a gain. The design is Candidate 1 of
[`coalton-ideas-rfc.md`](coalton-ideas-rfc.md), and what was counted is its §11.

Counted on `1cd4930` with `bun tools/coalton-step0.ts`, on the value IR after the passes:

- `image`: 43 calls pass a function, 84 calls of a polymorphic def have concrete type arguments.
  The calls that pass a function are of `:inline` defs (`seq` in `toolscript/sched` 14, `wf.then`
  of the toml package 10, `render.rest` 6): SBCL has the lambda and the `funcall` in one function.
  This was read from the emitted Lisp, not from a disassembly. The lambdas sink does not reach are
  in the section above.
- The calls with concrete types: `List.replicate` 14 (tables built once), `Maybe.default` 4,
  `List.set` 3, and `Int.ext`, `Int.shl`, `Int.shr` and `Word.or` with `W64` arguments, 13 together.
- `regex`, `json`, `csv`, `hash`, `crypto`: no call passes a function. `markdown`: 5 (`when`).
- BendHub's libraries: 342 calls pass a function and 691 have concrete type arguments, most in
  `gralha-text-scan` (`choose`, `branch`) and `stelliferous` (`bind_pair`), and in `Pair.fst`
  and `Pair.snd`. None of these packages has a workload under `bench/` or `tools/image-bench/`.

To take it up: first a workload over one of those packages, timed and with its bytes allocated;
then the pass, if the calls above are where its time goes.
