# IR and passes: what is decided to do next, and what a second review suggested

Written after step 3 of docs/pass-pipeline-rfc.md (strictness on the value phase). The review
quoted here read the tree at 6b76f48, before step 3; each item has the ruling on it.

## Decided: inlining by IR size (before the representation passes)

Now: a def is declared `inline` when its printed machine-phase body is at most 400 characters
(`INLINE_MAX`, src/lower/dup-check.ts `cl_def`), and at most `INLINE_EXP_MAX` with what it
inlines. In a huge unit a def called once is not inlined (`SINGLE_CALL`), unless its caller is
inlined in several places; that is why the defs are still emitted in rounds.

What is wrong with it: characters follow names, package prefixes and declarations, not code;
the length is taken before the text passes change the body; any pass that shortens a body
flips declarations it did not mean to (rebuild flipped 20); a representation pass renames
parameters and would flip more.

To do, as a step of its own, after step 3 is merged and before P:
- the size of a def is a count of IR nodes, taken once before the lowering;
- `SINGLE_CALL` is settled on the call graph of the unit, with no emit rounds;
- the node limit is chosen so that the set of inlined defs changes least against the
  character limit; judged by the scoreboard and the fasl sizes.

## The review's suggestions

### IR

| # | Suggestion | Ruling |
|---|---|---|
| IR-1 | Give value-phase nodes and variables their real `Ty` (pattern fields, `Let`, `Make`, `Call`) instead of `any` | Agreed. P needs the types of fields to split nested products and to find string leaves; step 6 (declarations) needs them too. Before P. |
| IR-2 | Take `Let.role` (matched, field, field-unread) out of the value phase: `Match.on` is the parameter, pattern variables carry the source names, the lowering binds a field only where the arm reads it | Agreed, as a step of its own before P. The roles are left from the time each step had to print the same text. rebuild.ts and strict.ts both step over them today. It changes the order local names are taken in, so the output changes in names only. |
| IR-3.1 | `Values` and `BindValues` in the value phase | Agreed, with P (already in the walkthrough's list). |
| IR-3.2 | `Ty` for a string's backing store and an index (`bend-str`, `fixnum`) | Agreed, with P. |
| IR-3.3 | `Frames.r` as several variables, so a frame loop of a def that returns several values needs no reading of forms | Agreed, at the P cutover; r-machine-notes.md marks the pair-result special case for removal then. |
| IR-3.4 | `evaluatesAll` and `piece` in src/pass/loops.ts from the node, not from `formOf` | Partly. The rule as written ("a Prim other than and/or/if evaluates all its arguments") is false: `u32_div` is `(if (= $1 0) 0 ...)` and does not read `$0` when the divisor is 0; the shifts are alike. The right source is `StrictOps.reads` of step 3 (src/pass/strict-ops.ts), which already answers it per operation. To do: loops.ts asks StrictOps, and `formOf` is no longer needed there. |

### Passes

| # | Suggestion | Ruling |
|---|---|---|
| Pass-1.1 | Strictness on value-phase nodes, an alias `Let` included | Done in step 3 (src/pass/strict.ts). |
| Pass-1.2 | `cheap` and an inline cost on value-phase nodes | `cheap`: done in step 3. Inline cost: decided above. |
| Pass-1.3 | Store each call site's argument kind once, for P and the lowering to read | Not as written. Step 3 has one function (`argKind`) that the analysis and the lowering both call with the same tables; a kind stored on a node would have to survive `clone`, `subst` and every rewrite of P. Open until the review of step 3 says whether the two calls can disagree. |
| Pass-2.1 | A structured signature per twin; the twin's id and Lisp name are functions of it | Agreed (the counsel's Q6). |
| Pass-2.2 | The normalizer gets "Match of a known constructor" and "alias Let, dead binding"; a twin's body is the def's body with the parameter replaced by a Make, normalized | Agreed (the counsel's note on N). |
| Pass-2.3 | A lazy product parameter of a loop is split from the round on where every Jump passes a made product | Agreed; it is the rule src/opt/pairs.ts has (lines 35-39). |
| Pass-2.4 | Develop products first, cursors second, behind a switch, comparing signatures with the text pass; cut over once | Agreed (the counsel's shadow mode). |
| Pass-3 | `f$r` of the reuse pass is a def of the unit with a variant; the validator checks linear use and that `Fill` is under no Thunk or Lam | Agreed, with M. |
| Pass-4.1 | The own-call accumulator rule also at self-calls that are not in tail position | Agreed as a later addition; it changes behaviour and goes through the scoreboard alone. |
| Pass-4.2 | A third loop kind for `cons` contexts (destination passing) | Agreed as a later addition, after counting what the 93 loops allocate in frames today. |

### SBCL

- `sb-ext:freeze-type` for each emitted defstruct: none is emitted today (0 in the generated
  base and regex files; base has 28 defstructs). No emitted struct is `:include`d by another,
  so freezing is sound. To try in step 6 and measure: compile notes, time, fasl size.
- `sb-ext:truly-the` where the IR has proved the type: today the emitter writes
  `(the T (bforce p))`, which SBCL checks at safety 1. `truly-the` drops the check, so a wrong
  `Var.ty` becomes undefined behaviour instead of a type error. Only after IR-1, only where the
  validator has the type, and with `--debug` keeping `the`; the conformance run at safety 3 is
  the gate. Step 6.

## Order from here

1. Step 3: review, fixes, merge.
2. Inlining by IR size.
3. IR-2 (roles out), IR-1 (types in), IR-3.4 (loops ask StrictOps).
4. P: IR-3.1, IR-3.2, signatures, normalizer rules; products, then cursors; cutover with IR-3.3.
5. M, B; the validator's linearity check.
6. Declarations from `Var.ty`; freeze-type; truly-the.
7. Additions: accumulator rule at non-tail self-calls; cons loops.
