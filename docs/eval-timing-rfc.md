# When the emitter computes a value

Status: draft, for a judgment. It states the facts and the choices. It does not choose.

## 1. The question

The emitter decides, for every Bend expression, when the Lisp computes it: where it is
written, earlier, or by need (a thunk, `make-bthunk` and `bforce`). Thirteen rules decide
this today. Each was added for one case: a benchmark, a stack overflow, a review. No
principle says what the next rule is, or when the set is complete.

The judgment asked for: one principle that says what is computed where it is written and
what is delayed, with the reason for each, so that a rule is derived and not found.

## 2. What Bend says

Located facts. `bend.ts` is `vendor/bend/bend2/bend.ts`; the guide is `bend guide` (2.0.40).

- B1. The checker's theory is by-value. "subject reduction for usage is claimed for weak
  by-value reduction of closed terms, the only reduction the machine performs"
  (`bend.ts:185-190`).
- B2. "no pass duplicates a term (wnf shares every argument, let value and field in a cell;
  the compiler is strict) ... a compiler may drop a copy the source spelled, never add one"
  (`bend.ts:191-195`).
- B3. Trusted claims: "subject reduction (for by-value reduction), progress, weak
  normalization of closed live terms, no closed live inhabitant of Empty"
  (`bend.ts:230-232`). Every live self-call descends on a strict subterm (`:228-229`).
  An `@unsafe` def is outside these claims (`:233-235`); so is a type position or an erased
  argument (`:214-215`).
- B4. The guide: termination is mandatory; mutual recursion is not allowed; a closure is
  called at most once; a variable is used at most once unless marked `+` on a Data type.
- B5. Not found, in the guide or the source: an evaluation order of the language; a
  statement that the order is left to the implementation; that the interpreter is by need;
  that `Bool.pick`, `Bool.and` or `Bool.or` may leave an operand uncomputed. In Base they
  are ordinary functions that match on the first argument (`base.bend:635-647`, `674-679`).

So, for live code without `@unsafe`: every expression has a value, computing it ends, and
no order of computing changes a value. A thunk is never needed for the value.

## 3. What the implementations do

Observed, not specified. In each program a value nobody reads is `pow2(60n)`, past the Nat cap
(2^48-1). The rows are the cases of `test/fixtures/boundary.bend` and probes run for this
document, each in all three (Bend 2.0.40, emitter `a2-ir@64e979a`).

| Where the unread value is written | `bend f.bend` | `bend f.bend -o x` | emitter |
|---|---|---|---|
| a `let` initializer | 7n | Nat-cap error | Nat-cap error |
| a constructor field | 7n | Nat-cap error | Nat-cap error |
| an argument of a function value | 7n | Nat-cap error | Nat-cap error |
| an argument for a parameter the def does not read on that path | 7n | Nat-cap error | 7 |
| a loop's next accumulator (names itself) | 7n | Nat-cap error | Nat-cap error |
| a loop's next state made from its own pieces (branch `a2-ir`, not on `main`) | 7n | Nat-cap error | Nat-cap error |
| a loop's next state made from another parameter's pieces | 7n | Nat-cap error | 7 |
| the side `Bool.pick` does not take | 3n | Nat-cap error | 3 |
| the second operand of `Bool.and(False, ..)` | 3n | Nat-cap error | 3 |
| the second operand of `Nat.sub(0n, ..)` | 0n | Nat-cap error | 0 |

- The interpreter computes by need and has no Nat cap. Both are observed behaviour.
- The native compiler computes every argument and every parameter, and has the cap.
- The emitter is between the two. Its README states the boundary: when the Lisp returns, the
  value is Bend's; it may meet a limit where the interpreter does not.

## 4. The emitter's rules today

From the source (`src/pass/strict.ts`, `src/lower/to-values.ts`, `src/lower/to-machine.ts`,
`src/pass/loops.ts`, `src/pass/merge.ts`). The last column is what the rule is for: V = the
value would be wrong without it; L = it avoids a limit (stack, heap, Nat cap); C = it saves
work or allocation.

| # | Rule | For |
|---|---|---|
| 1 | A parameter the body does not read on every path is lazy (`always`, `settle`). | C, L |
| 2 | An argument for a lazy parameter: a constant or a variable passes as it is; cheap and total is computed before the call; else a thunk (`argKind`). | C |
| 3 | Cheap: proven to end without error in at most 64 steps, reading no variable that may hold a thunk (`cheap`, `CHEAP_MAX`). | C |
| 4 | An argument for a strict parameter and every constructor field are computed where written. | (none: the default) |
| 5 | `and`/`or` compute the second operand only when needed; `Bool.pick` computes one side. | C, L |
| 6 | `Nat.sub`, `Nat.mul`, `Nat.min` skip the second operand when the first is `0n` (as the Base definitions read). | L |
| 7a | Loop: an argument that names the lazy parameter it is for is computed in the round. | L (a thunk per round wraps the last: stack) |
| 7b | Loop: the same over a ring of parameters each made from another. | L |
| 7c | Loop: the same when the parameter is only passed on to a call. | L |
| 7d | Loop: an argument made from the parameter's own pieces is computed in the round (`a2-ir`). | C |
| 8 | A lazy variable is forced where it is read; passed on, it is not forced. | (mechanism) |
| 9 | A `let` initializer is computed where written. | (none: the default) |
| 10 | A match field is read only if used; a field that is not cheap to read is read in the one inner arm that uses it. | C |
| 11 | A recursive call becomes a loop with frames only on paths that always compute the call. | (keeps 1–5) |
| 12 | A buffer loop keeps the order and the number of evaluations before the recursive call. | (keeps 1–5) |
| 13 | Merging a loop of several defs into one def puts an argument where the body reads the parameter. | (keeps 1–5) |

No rule is marked V. That follows from section 2.

How the rules came: 1–5 are the original design (by need as in the interpreter, strict
where proven the same). 6 came from a review that compared 51 built-ins with their Base
definitions. 7a came from a stack overflow at 100,000 rounds; 7b and 7c from programs that
overflowed the stack under 7a; 7d from a benchmark (bend-kit's json parser made a thunk per
step: 69% of its allocation). The first version of 7d also counted the pieces of other
parameters on a ring; a review showed a program where it computed a value the round had no
claim on, and it was narrowed.

A rule that was tried and removed: a thunk chained to the thunks it follows, to keep 7a by
need without the stack. It exchanged the stack for the heap (ten million rounds exhausted
it) and put a second kind of thunk into `bforce`.

## 5. An experiment: every parameter strict

One line changed (no parameter is made lazy; rules 2, 3, 7, 8 then have nothing to do; 5 and
6 stay). Not kept; measured on `a2-ir@64e979a`.

- Thunk sites in the host image's generated code (81 modules): 425 → 0.
- The image's 72 cores against the interpreter: 36,402 cases, 0 differ (59 the interpreter
  could not run, the same 59 as before).
- `bench/text` (json, csv, markdown; 11 ops): all answers equal. Fastest call: markdown
  `to_html` 5.14 → 4.29 ms and 30.4 → 22.6 MB; json `unique.keys` 3.86 → 2.91 ms; the rest
  within 2%.
- The image's bench, 29 rows, alternating runs: median 0.99. Faster: regex `\p{Lu}{4}\d{4}`
  is_match 0.61 (88 MB → 0), toml 0.88, five regex rows 0.87–0.91. Slower: the wire
  workload (a chat stream's events) 1.50 and 1.53, with 1.9 times the allocation. The cause
  was not looked into.
- The emitter's fixtures against the interpreter: 9,126 cases compared, 73 differ, all in
  `lazy.bend`, the fixture written to hold by-need behaviour (seven defs). Not inspected
  case by case: a differing case here can be a limit met or a recursion of 4 billion steps
  that by need never runs.
- 21 unit tests fail; they assert the shapes of rules 1–3 and 7.

Not measured: the hub's 146 pure packages under this change; the native compiler on the
same benches beside it (the tables in `bench/` have native columns for the unchanged
emitter); how often real code relies on an unread argument being expensive.

## 6. The choices

A. **As the native compiler: compute everything where it is written.** Keep only what the
   source itself makes conditional (a `match` arm; and, by rule 5 or not, the operands of
   and/or and `Bool.pick`). Rules 1–3, 7, 8 go, with the thunk runtime. The boundary becomes
   one sentence: the Lisp computes what the native binary computes. Cost: work the
   interpreter skips is done (the wire rows; any code that passes an expensive argument a
   branch does not read). Whether rule 5 stays is a choice inside A: the native compiler
   computes both sides of `Bool.pick` and both operands of and/or (section 3).

B. **As the interpreter: by need, and strict only where proven the same.** Today's
   direction. The proof obligation is "same value, and no limit met that by need does not
   meet". Rules 7a–7d do not meet it; they are exceptions to B, each with its own argument.
   B needs a statement of which exceptions are allowed and why, or 7a–7d go and their costs
   come back (the stack at 100,000 rounds; the json parser's thunk per step).

C. **Strict by default, delayed by a stated cost rule.** An argument is computed where
   written unless a rule says its work may be large and unread: for example, not proven
   cheap and bound to a parameter some path does not read. This is rule 1–3 with the default
   turned over. It keeps thunks, fewer of them; it needs the cost rule stated.

D. Another line the judge sees.

## 7. What to judge

1. Which of A, B, C or another is the principle, given section 2: Bend defines values and
   not an order, and its own compiler is strict.
2. For the principle chosen: which of the rules in section 4 it derives, which it removes,
   and which need a different statement.
3. What the emitter should promise a user, in one or two sentences, in place of the README's
   boundary bullet.
4. What must be measured or checked before the change is made, beyond section 5.
5. Whether rule 7d as it stands on `a2-ir` should be merged before, with, or not at all.
