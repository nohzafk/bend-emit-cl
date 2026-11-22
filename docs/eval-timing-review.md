# Counsel verdict: when the emitter computes a value

Read: docs/eval-timing-rfc.md, /tmp/timing/ev-bend.md, ev-rules.md, src/pass/strict.ts (whole), docs/strict-values-notes.md (whole), README.md:201, bend.ts:160-238 and 2860-2889, guide (saved /tmp/timing/guide.txt), test/fixtures/lazy.bend (whole), loops.ts:1-18. Probes in `.variants/counsel/` (git-ignored, left there). "E" = evidence I read or ran; "H" = my inference.

## New evidence (not in the draft)

- E1. `bend file.bend` runs by need only when `main` returns a value. Guide:548 "check; run main (IO compiled; a value normalized)", :559-560 "A `main` that returns `IO` runs compiled; one that returns a value is normalized by the checker (slow for big work)".
- E2. Probe, Bend 2.0.40, same defs, only `main` differs. `keep(False, pow2(60n))` with `main -> Nat`: `7n`. Wrapped in `main -> IO(Unit)` + `IO.print`, same command `bend f.bend`: "a Nat past the largest immediate 2^48-1". Same signal for `Bool.pick(Nat, True, 3n, pow2(60n))` and `Bool.and(False, ..pow2(60n)..)` under an IO main.
- E3. The by-need machine is documented in source: bend.ts:2865-2870 "a term entering a spine (an argument, a let value, a demanded match field) becomes a share Var: ... its value the raw term; the machine overwrites the value with its whnf ... so shared work runs once". bend.ts:191-193 names both ways of not duplicating a term: "wnf shares every argument, let value and field in a cell; the compiler is strict".
- E4. Probe: `keepf(False, u => pow2(60n))` (argument is a function value, callee calls it on one arm) under an IO main prints `7`. A function value is Bend's explicit delay, in the strict lane.
- E5. Probe: `count(n, +ok) = match n: 0n: ok; 1n+p: Bool.and(ok, count(p, ok))` at n = 3,000,000 under an IO main: `bend f.bend` → "memory fault (machine stack overflow?)"; `bend f.bend -o x; ./x` → `T`. Bend's own two compiled runs disagree on a limit.

## 1. Principle: A as the contract, with one licence (so "D", closest to A)

**By value is the contract. An expression is computed when control reaches it. The emitter may leave out a computation nothing reads, by static means only; it never computes what control does not reach, and never makes a runtime thunk.**

Reasons:
- (E1, E2, F1) Bend has one execution model for programs: strict. The by-need machine is the checker's normalizer, which the guide calls "slow for big work" and which only prints a value-`main`. Any Bend program with effects already computes unread arguments and both sides of `Bool.pick` under Bend's own tool. B imitates the normalizer, not the language's runtime. This also answers most of "does outside code rely on an unread expensive argument": such code already pays for it in every IO program (H: assumes packages get used from IO programs).
- (H, the completeness argument) A timing rule can be complete only if it is decided by the expression's syntactic position: one entry per node kind, total over the grammar. Today's rules are indexed by analysis facts (`lazy`, `thunked`, `cheap`, `made`, `parts`); a set of exceptions to an analysis has no closure condition. That is why nobody can name the next rule.
- (F7, notes:86-128, H) By need on a finite stack has limits of its own (thunk chains). 7a–7c do not serve the language; they repair rule 1. The chained-thunk trial showed the repair cannot be exact. Under B every missing repair is a broken promise; under the contract a missing optimisation costs only time.
- (E4, guide:83-85) Bend gives the programmer an explicit delay (function value, `match`) and no explicit force. Strict default leaves timing in the programmer's hands; by-need default leaves a space leak unfixable from source.
- (F6) Measured: no thunks is faster or equal on everything but one workload, with 0 value differences.
- (H) Lazy modes are part of every def's calling convention (settle over the unit, `fixed` for twins, --iface, bforce at reads, untyped parameters, host-held thunks README:198, the open thunk-concurrency item). All of that goes.

C is rejected as stated: "rule 1–3 with the default turned over" is today's behaviour renamed (a parameter read on every path is already strict; a cheap argument is already computed). No cost rule is named and F6 has no data for one.

The licence ("may leave out, statically") covers dead values and one mechanism: when a call is inlined, a non-bare argument may be placed at the parameter's read, if that read happens at most once per activation (not inside a function value, not across a Jump, not in a loop arm). No runtime object, no chain, computes a subset of by-value. This is where future wins of the "unread expensive argument" kind belong, as inliner policy judged by measurement, not as timing semantics.

Would change the answer: (a) upstream states that programs may rely on by-need (e.g. the compiled lanes become lazy); (b) hub packages where all-strict Lisp newly meets a limit on a case that `bend` with an IO main completes; (c) the wire cause is a general pattern that inline-and-sink cannot recover and that the user ranks above the calling-convention gain. Then: thunks as an unpromised optimisation under the same contract, with one safety condition replacing 7a–7c: a thunk never captures a variable that may hold a thunk.

## 2. Each rule

| # | Fate | How |
|---|---|---|
| 1 | removed | every parameter is a value |
| 2 | removed | arguments computed before the call |
| 3 | removed | `cheap`, `CHEAP_MAX`, `stepsSeen`, second phase of `settle` go |
| 4 | derived | the default, now for every parameter |
| 5 | restated, kept, promised | `Bool.and`/`or`/`pick` are conditional forms: the inline-and-sink licence applied always to three Base selectors. Not derivable from by-value (E2: Bend compiled computes both). Kept because it costs nothing in Lisp and E5 shows what its absence does to the stack. H, not checked: that loops.ts turns E5's shape into a loop only because of rule 5 |
| 6 | removed | its two reasons were matching the normalizer and lazy parameters read only there; both gone. Costs a test at 18 sites for no measured gain. (Keeping it is allowed by the licence; nothing promises it.) |
| 7a–7d | derived | a Jump argument is computed where written. `roundVars`, `Round`, `argKind` go |
| 8 | removed | no Force/Pass/Thunk; `make-bthunk`/`bforce` leave generated code (keep the runtime definitions one release for code already loaded in a live image) |
| 9 | derived | default |
| 10 | restated | instance of the licence: a projection nothing reads is left out; a late field is sunk to its one reader |
| 11, 12 | restated | "preserve the set of computations"; side condition shrinks to: the call is not under a conditional form (match arm, rule 5 operand) or a function value |
| 13 | restated | instance of the licence; binding the argument at the call's place is equally valid. Must never duplicate |

## 3. The promise (replaces README:201)

> The Lisp computes an expression when control reaches it, as Bend's compiled programs do: a binding's initializer, a constructor's field and every argument of every call are computed where written, read or not. Control does not reach an arm a `match` does not take, the body of a function value before it is called, the second operand of `Bool.and`/`Bool.or` once the first decides, or the side `Bool.pick` does not take; the emitter may leave out a value nothing reads and never computes one control does not reach. When the Lisp returns, the value is Bend's (`@unsafe` aside); whether the `Nat` cap, the stack or the heap is met on the way is the Lisp's own, so `bend file.bend` printing a value-`main` (by need, no cap) may answer where the Lisp signals.

Do not promise "the Lisp computes what the native binary computes" (draft's A wording): E5 shows Bend's own runs differ on limits, and rule 5 makes the Lisp compute less.

## 4. Before the change, in order

1. **The 73 lazy.bend differences.** Acceptance: each is a Nat-cap signal that `bend` with an IO main also gives for the same call. H from reading the fixture: all are (`lazy_choice`, `late_k`, `self_read`, `rec_read`, `round_q`, `round_s` each put `pow2(k≥48)` in an unread place; none is a long recursion). Any other kind of difference is a bug.
2. **Wire.** On the current emitter count thunks created vs forced per site on the wire run. Created ≫ forced with heavy bodies = skipped work, which Bend compiled would also do; then it is the host's Bend source (or inline-and-sink later), not a blocker. Otherwise it is an emitter regression under the flag (candidates, H: twins' `fixed` modes left lazy while callers changed; lost typing/splitting; `hold`) and must be fixed first. Also settle whether thunk sites went 425 → 0 (draft) or 425 → 1 (agenda #202), and what the one is.
3. **Dead positions.** Confirm erased (`-`) arguments, type arguments and proofs are gone before the value phase: bend.ts:214-215 lets them diverge, and all-strict must not compute them. (0 of 36,402 differing suggests yes; not read.)
4. **Hub, 146 pure packages** under the flag: values equal to the current emitter; every new signal/overflow/timeout listed and reproduced with an IO main under `bend`.
5. **Loops and limits.** `--report loop` before/after over the image: no def stops being a loop. The round_* fixtures at 1M and 10M rounds on the default stack and heap.
6. **Host.** Does host-app's Lisp pass or hold thunks to generated defs? A parameter that was lazy and becomes typed must not receive one.

Order of the change: (i) merge 7d; (ii) put the promise and a limit oracle in place: values against the normalizer as now, "was it computed" against Bend compiled with the Nat cap as detector (boundary.bend's method); (iii) all-strict behind the flag, run 1–6; (iv) make it default, rewrite lazy.bend and the 21 unit tests to assert the contract; (v) delete rules 1–3, 7, 8 and the settle machinery; (vi) remove ZERO_FIRST separately; (vii) only then performance work, inline-and-sink first if wire calls for it.

## 5. Rule 7d

Merge **before**, as it stands, and add no further round rule. Under the contract it is derived (a state computed where written); only pure B rejects it, and 7a–7c already left pure B. It is reviewed, F6's baseline includes it, and the flip has gating measurements of unknown length. Mark boundary.bend's `by_need_of_other` (asserts 7 from the Lisp) as current behaviour, not promise: it flips at step (iv).

## 6. The draft

- **Wrong:** B5/F4 "that the interpreter is by need: not found in source". bend.ts:2865-2870 describes it (E3).
- **Over-read:** §2 takes "weak by-value reduction" (bend.ts:185-190) as an eager order. That passage is about usage under substitution; the machine it describes shares cells, i.e. by need. The quote does not carry A; E1/E2 do.
- **Missing, decisive:** E1/E2. §3 presents `bend f.bend` and `-o` as two peer implementations; the first column holds only for a value-`main`.
- **Missing:** E5 (limits differ between Bend's own runs, so no boundary may be stated as equality with native); E4 (explicit delay exists); the non-benchmark costs of lazy parameters (calling convention, typing, host thunks, concurrency).
- **Table, §4:** rule 1's "L" means doing better than Bend compiled; 7a–7c's "L" is a limit rule 1 created. Shown as peers, they hide that 7 exists because of 1. Rule 5's "L" (tail position, E5) is not mentioned where the draft calls rule 5 "a choice inside A".
- **Option C** is not a distinct option until its cost rule is written.
- **§2 last line** ("no order changes a value") needs its `@unsafe` clause where the choice is made: for `@unsafe` code the order is semantic, and only the strict lane is a reference for it.
- **Framing:** §7.1 "given section 2: ... its own compiler is strict" leans to A on the weak ground and omits the strong one. The conclusion survives; the stated reason does not.

## Not established

Why wire slows (step 2). What the 73 cases are, case by case (step 1; fixture read only). Hub behaviour (step 4). Whether inline.ts today binds or sinks a non-bare argument. Whether rule 5 is what makes E5's shape a loop in the emitter. Whether upstream intends anything about by-need beyond guide:559-560. Why the native binary survives E5 where the runner does not (bigger stack or clang's doing; not looked into).
