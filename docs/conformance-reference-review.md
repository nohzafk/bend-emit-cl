# Counsel verdict: what the conformance tool compares against, and what fails

> **Superseded.** This verdict keeps the normalizer (`bend <file>`) as the value reference; the conformance tool no longer does. Bend's native build is its only reference, because the emitter promises the native build's semantics (strict, Nat cap 2^48-1), not the normalizer's, and the normalizer is where the tool waited: a function whose Nat values pass some ten thousands overflows or hangs there, and three fixtures took 84-110 s there and under 1 s natively. The rest of this document is the verdict as it was given.

E = evidence I read or ran. H = my inference. Probes are in `vendor/bend-emit-cl/.variants/counsel2/` (git-ignored, left there). No tracked file was changed.

## Answer in one paragraph

Keep the normalizer as the value oracle. Add Bend's native build as a witness, consulted only for a case where the Lisp gives no value (Nat cap, stack, heap, timeout) and the normalizer does. The run fails when the native build answers that call; it does not fail when the native build gives no value either. This replaces the 0-DIFF gate with one that has a meaning: the Lisp answers wherever Bend's C lane answers, and its values are Bend's. No ledger and no bounded generation are needed.

## New evidence

- **E1. `bend f.bend` on an IO main is the JS lane.** `comp.ts:1130-1134` (`io_run` builds `js_lib(book)` and runs it with `new Function`); `main.ts:1104-1108` branches on `Comp.io_type`. So F2 examined exactly Bend's two lanes, JS and C.
- **E2. Both lanes are strict and share the cap.** Seven probes, each run three ways (`bend f.bend`, `-o f.js` + node, `-o f.bin`). `Nat.add(7n, Nat.sub(0n, pow2(255n)))`, `keep(False, pow2(60n))`, `pow2(48n)`, `pow2(53n)+1`: all three exit 1 with "bend: a Nat past the largest immediate 2^48-1". `pow2(47n)`: all three print the value. Source: `comp.ts:6001-6006` (JS `nat_chk`, `n > 281474976710655`), `comp.ts:199-204` (one table for C and JS).
- **E3. The lanes differ on stack depth only.** `deep(3000000n)` and the `Bool.and` recursion at 3,000,000: `bend f.bend` and the JS file exit 1 "memory fault (machine stack overflow?)"; the native binary prints the value. F3's E5 is this JS-versus-C difference.
- **E4. Both lanes also leave out a dead binding.** `x = pow2(60n)` then `7n`: JS 7, native 7, Lisp 7 (`comp.ts:2325-2327`, `let_live`). An unread constructor field `Two{pow2(60n), 7n}`: all three signal the cap. `Bool.pick` and `Bool.and` with the unneeded side `pow2(60n)`: both Bend lanes signal. An untaken match arm: both return 7. `ign(pow2(60n))` with a one-line `ign`: the Lisp returns 7 (run through `conformance.ts --no-record` on `.variants/counsel2/fx/dead2.bend`).
- **E5. The 20 turn/cover cases get no answer from either Bend lane.** The records in `test/repros/core.*.diff*` at 9dbdb57 all shrink to an input holding `Merged{48n}`. I ran 8 of the 13 distinct recorded calls against a copy of the core: the normalizer returns the recorded value; the native binary and the JS file both time out at 25 s (8 of 8 each). Cause (E): `turn/cover/core.bend:53-58` defines `pow2(j)` as `Nat.add(pow2(p), pow2(p))`, which is 2^48 calls in a strict lane. A probe of that shape at 24 takes 0.05 s native, so 48 is about ten days. (H: the Lisp reaches the cap inside the 2 s case limit because it computes `pow2(p)` once; not read.)
- **E6. "NOT RUN by bend" hides Lisp errors today.** `conformance.ts:1241-1242`: a case counts as compared only when both answers are non-null; with the reference null, a Lisp answer of `<lisp: …>` of any kind is counted "not run" and never looked at. A Lisp condition is one string with no class (`conformance.ts:800-812`).
- **E7. A single-case native witness is cheap and already exists.** `nativeRun` (`conformance.ts:895-904`) builds the driver with `-o` and parses `Out{…}`; `lane(…, perCase)` already runs one case alone. On the 829-line cover core, one case: build 0.34 s, run 0.15 s; JS 0.08 s + 0.05 s. A value-`main` binary prints in the normalizer's format (`None{}` in all three).
- **E8. The arity limit is the driver's `Out`.** `comp.ts:2744-2746`: more than 247 parameters or 255 constructor fields. `bendSrc` gives `Out` one field per function (`conformance.ts:664-665`). H: a one-case driver has one field and cannot meet it.

## 1. What "correctness" means, as a checkable rule

Three outcomes per lane: a value, a limit (cap, stack, heap, timeout), or another error. N is the normalizer, L the Lisp, C the native build of the same call.

| N | L | C (run only when needed) | Result |
|---|---|---|---|
| value | same value | not run | equal |
| value | different value | not run | **FAIL**, always |
| any | error that is no limit | not run | **FAIL**, always, including when N did not run |
| value | limit | value | **FAIL**: the Lisp gives no value where Bend's C lane does |
| value | limit | cap, fault or timeout | LIMIT: counted, listed, not a failure |
| value | limit | build failed | **FAIL** (harness fault) |
| none | value | not run | UNCHECKED: counted, as "not run" is now |
| none | limit | not run | counted with UNCHECKED |
| any | lane crashed | not run | **FAIL**, as now |

Why this is the rule (H, resting on E2 and E4): the Lisp computes a subset of what Bend's compiled program computes (strict, minus the `Bool.and`/`or`/`pick` sides and sunk values), with the same cap. So if the C lane answers, no reached computation passes the cap, and a Lisp cap signal means the Lisp computed something it should not have. "Both signal the cap" is too strong a test: E5 shows the Bend lanes hang instead. "C gives no value" is the right condition.

## 2. The reference: two, with one role each

| Reference | Role | Detects | Cannot detect |
|---|---|---|---|
| Normalizer (`bend f.bend`, value main) | value oracle, every case | a wrong value, on the most inputs: it has no cap and is by need, so it answers almost wherever the Lisp does | whether a Lisp limit is legitimate (the 20 cases) |
| Native build (`-o`) | limit witness, only on a Lisp limit; value oracle for F32 as now | a computation control does not reach, when it meets a limit; a limit regression where C answers | anything on a call where C itself hangs or faults |
| JS (`bend f.bend` IO main, or `-o f.js`) | none in the gate | same as native, less often | its shallow stack (E3) would excuse more Lisp limits than native does |

- Do not make a strict lane the main reference. On turn/cover it hangs (E5), and it gives no value where the Lisp returns under its licence (E4, `ign`), so value coverage drops.
- No reference detects, on random inputs, a computation the Lisp skipped that it promised to do: purity keeps the value, and "Lisp returns where C signals" is also what the licence produces. Only designed cases (boundary.bend) pin that.
- A limit regression where C also gives no value moves the LIMIT count and does not fail.

## 3. Should "Lisp signals a limit, reference returns" fail

Yes when the native build answers the call; otherwise no. That check is the replacement for the 0-DIFF gate. I recommend against a ledger: it records what happened, not whether it was right, and it churns whenever a core changes. I recommend against bounding the generator: the large Nats are the detector. Print the LIMIT count in the summary line and in run-all's last line so a jump is visible. Stack, heap and timeout get the same rule as the cap; they are 0 today, so nothing loosens.

## 4. The README promise

- Name the lanes: the two "compiled programs" at README.md:201 are Bend's JS lane and C lane (E1).
- Add the one sentence that makes it testable: on a call Bend's native build answers, the Lisp does not meet the Nat cap. Do not promise this for stack or heap; the tool gates them, the README should not.
- "A binding's initializer … read or not" overstates: a never-read binding is left out by the Lisp and by both Bend lanes (E4). The licence sentence covers it; the list reads as if it did not.
- To test the promise rather than state it: the two rules of section 1, plus boundary.bend as a table asserted on the Lisp **and** on the native build per def. Today only the SBCL side is asserted (F5). Expected from E4: field and call argument signal in both; match arm returns 7 in both; `Bool.and`/`or`/`pick` return 7 in the Lisp and signal in native.

## 5. Stages

1. **Classify, change no gate.** Tag each Lisp condition as cap, stack, heap, timeout or other. Make "other" fail even when Bend did not run the case (closes E6). Print class counts in the summary.
2. **Witness.** For each case with N a value and L a limit, call the existing one-case `nativeRun`; apply the table. turn/cover should go to 0 failures, 20 LIMIT.
3. **Promise.** The README sentences and the boundary table on both lanes.
4. **Optional.** Native as a second value oracle for UNCHECKED cases (17 in fixtures, 31 in turn/cover); needs the driver's `Out` chunked (E8).

Measure before committing to stage 2:
- The witness outcome for all 20 cases and across the 73 cores (I ran 8 calls, all timeouts).
- Added wall time: each LIMIT case costs the whole witness budget (10 s at `CASE_SECS * 5000`), so about 200 s serial for turn/cover; run them in parallel.
- Whether a one-case native build works for every `--modules` core, including the 31 that fail whole-file.
- How the runtime signals the cap: a condition class of its own, or text to match. Not read.
- How many "not run" cases hide a `<lisp: …>` answer, by class (stage 1 shows it).

## 6. What in F1-F8 and the user's position would mislead

- **"As long as we keep the correctness"** is half a gate. "When the Lisp returns, the value is right" is met by an emitter that always signals. The 0-DIFF gate also tested that the Lisp answers; that half needs the witness rule, and it fits the user's other sentence ("align with native C").
- **F5 and the earlier verdict's acceptance test** ("each new signal reproduced with an IO main under bend") cannot be met for these 20: Bend compiled does not signal on them, it hangs (E5).
- **The normalizer is not a lane.** Today's reference is a third Bend evaluator. Aligning limits with native C is right; values should still come from the normalizer.
- **F2's "not examined"** is now examined: E1-E3.
- **F6:** the arity failure is the driver's shape (E8), not a property of native as a reference.
- **Missing from F1-F8:** timeout as an outcome, and E6.

## What would falsify this

- A call where native answers and the Lisp legitimately meets the cap, for example a value Bend's C lane drops and the Lisp computes. One such case means align the emitter; many mean the subset claim is wrong.
- Bend's two lanes disagreeing on the cap or on strictness somewhere beyond my probes.
- Witness timeouts flipping under load (a native answer near the budget).

## Not established

The Lisp runtime's condition classes. Witness results beyond the 8 calls. One-case native builds on module cores. Why the Lisp is fast on `pow2` here. Whether `ign(pow2(60n))` signals in the Bend lanes (only the `keep` shape was run there).
