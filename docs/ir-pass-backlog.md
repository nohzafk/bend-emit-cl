# IR and passes: what is decided to do next, and what a second review suggested

Written after step 3 of docs/pass-pipeline-rfc.md (strictness on the value phase). The review
quoted here read the tree at 6b76f48, before step 3; each item has the ruling on it.

## Decided: inlining by IR size (before the representation passes)

Done. A def is declared `inline` by the weight of its value-phase body (`src/pass/inline.ts`),
decided once before the defs are lowered; the defs are lowered and printed once, no rounds.

- Weight: a variable, a constant and a binding 0; an operation, a constructor, a field read, a
  function value 1; a call 2; a match 1 for each arm that computes something. SBCL's cost at an
  expansion follows these, not the length of a name.
- Limits: body 24, body with its inline callees 96, a caller that inlines nothing 1800, a body
  compiled for compile time 480. A loop is never compiled under that policy: it turns off local
  inlining and full constraint propagation.
- How the limits were chosen. At body 16 the set of inline defs changed least against the
  character limits (198 lost, 178 gained), and regex ran 1.15 to 1.9 times slower: `dfa_go`,
  `scan_step`, `learn`, `map_seek` were lost. At 24 no workload is slower, a few are faster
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
| IR-2 | Take `Let.role` (matched, field, field-unread) out of the value phase: `Match.on` is the parameter, pattern variables carry the source names, the lowering binds a field only where the arm reads it | Done. A field the source does not name has an empty hint. The matched value keeps a variable of its own, on the Match (`Match.self`): a read of it in an arm is a read of a value at hand, and is told from a read of the parameter the Match is on, which may hold a thunk. Without it (the first version) the loop rule "an argument that reads the accumulator is computed in the round" took a read of the matched value for a read of the accumulator and computed an argument the source never does. A field that is cheap to read is bound where its arm begins, also when one inner arm reads it: the text Cell Reuse Pass finds a record taken apart by the reads at the head of a body. A field that is not cheap to read (half of an Array, a String's tail) is bound in the one inner arm that reads it. |
| IR-3.1 | `Values` and `BindValues` in the value phase | Done, with P. |
| IR-3.2 | `Ty` for a string's backing store and an index (`bend-str`, `fixnum`) | Done, with P (`bstr`, `idx`). |
| IR-3.3 | `Frames.r` as several variables, so a frame loop of a def that returns several values needs no reading of forms | Done (`Frames.rs`); the pair result read from the forms of the holes is gone. |
| IR-3.4 | `evaluatesAll` and `piece` in src/pass/loops.ts from the node, not from `formOf` | Partly. The rule as written ("a Prim other than and/or/if evaluates all its arguments") is false: `u32_div` is `(if (= $1 0) 0 ...)` and does not read `$0` when the divisor is 0; the shifts are alike. The right source is `StrictOps.reads` of step 3 (src/pass/strict-ops.ts), which already answers it per operation. To do: loops.ts asks StrictOps, and `formOf` is no longer needed there.  Tried once after IR-1 and taken back: asking the printer's table per operation (the form of the operation over placeholders: a plain call of one function, each argument once, in order) gave another answer than the node's own form on three defs of the image (`order.put` of unicode and two more stopped being buffer loops) and on three tests; the cause was not found. It gains no behaviour, so it waits until the printer's tables are asked by node (step 8). |

### Passes

| # | Suggestion | Ruling |
|---|---|---|
| Pass-1.1 | Strictness on value-phase nodes, an alias `Let` included | Done in step 3 (src/pass/strict.ts). |
| Pass-1.2 | `cheap` and an inline cost on value-phase nodes | `cheap`: done in step 3. Inline cost: decided above. |
| Pass-1.3 | Store each call site's argument kind once, for P and the lowering to read | Not as written. Step 3 has one function (`argKind`) that the analysis and the lowering both call with the same tables; a kind stored on a node would have to survive `clone`, `subst` and every rewrite of P. The reviews of step 3 found no argument that the two calls give different kinds, so it stays one function. |
| Pass-2.1 | A structured signature per twin; the twin's id and Lisp name are functions of it | Done (src/pass/sig.ts). The suffix is unique among the signatures of one def. |
| Pass-2.2 | The normalizer gets "Match of a known constructor" and "alias Let, dead binding"; a twin's body is the def's body with the parameter replaced by a Make, normalized | Done (src/pass/normal.ts), for a twin's body only: two reviews found the rules unsound on a def in general. |
| Pass-2.3 | A lazy product parameter of a loop is split from the round on where every Jump passes a made product | Done in src/pass/products.ts: a lazy parameter that may hold a thunk is split where every Jump gives a product that is safe to take apart. |
| Pass-2.4 | Develop products first, cursors second, behind a switch, comparing signatures with the text pass; cut over once | Done, not as one cutover: products were compared in shadow and cut over first, cursors were developed behind a switch, compared def by def over the image, and cut over second (docs/p-values-plan.md). |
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

Done: step 3, inlining by IR size, IR-2, IR-1, and P (products, then cursors; the text pairs,
peel and cursor passes are deleted). IR-3.4 waits for step 8.

1. M, B (the Cell Reuse Pass and the String Builder on the IR); the validator's linearity check.
2. Declarations from `Var.ty`; freeze-type; truly-the.
3. Additions: accumulator rule at non-tail self-calls; cons loops; a rest of a string returned
   in a pair, as an index.

## The type declarations of step 6: where SBCL loses a type

The emitter writes for SBCL's compiler, which derives types bottom-up and does the unboxing:
a pass that does what SBCL does is wasted, and a form that makes SBCL derive `t` costs every
operation after it a generic call and a box. The notes that remain under speed 3 come from
four places where it derives `t` (or too wide a type), and the IR now holds what closes each.

| Where | Why SBCL loses it | What to print |
|---|---|---|
| `(car x)`, `(cdr x)` of a List | a cons holds anything | the field's binding declared from the pattern variable's type (IR-1 gives the element type and the list type): `(the <type> (car s))` or a `declare` on the bound variable |
| `(bforce x)` | a thunk's value slot is `t` | `(the <type> (bforce x))` from the Force's variable; the text pass forceTypesCl goes |
| a loop's slots (`$0`, `$1`, …) and a frame loop's result | an ftype is an assertion at entry; after `psetq` the slot is `t` | `declare` from each arm's parameter types and `Frames.r`; needs `Ty` for a cursor's string (`bend-str`) and index (`fixnum`) (IR-3.2); the text pass loopTypesCl goes |
| a loop of several defs (`$pc`) | its arms share slots of different types, so none is declared (B4) | slots allotted by (position, Lisp type): arms share a slot only where the type is the same, and every slot is declared |
| `nat-chk` | its parameter is `integer` and only the upper bound is tested, so the result may be negative for SBCL | `(the bend-nat n)` in the branch that returns, or the parameter as `(integer 0 *)` |

`freeze-type` and `truly-the` are in the table above (IR/SBCL rows); `truly-the` only where the
validator's type check holds and under `--debug` never.

## Step 6 note: fixed-width integers (from the user)

- SBCL compiles `(logand #xffffffffffffffff (+ x y))` to one machine instruction, unboxed, when it
  knows the operands are `(unsigned-byte 64)`: its modular arithmetic. A source integer of a fixed
  width should be emitted in that form, with the operand types declared.
- SBCL 2.6.x on x86-64 and ARM64 keeps signed 128-bit integers unboxed in a register pair
  (not for division).
- What it bears on here: bend-kit's W64 is a record of two U32 (hi, lo), and the product pass
  spends twins on keeping it in its parts. A W64 emitted as one `(unsigned-byte 64)` would need
  no parts. That is a change of a type's representation, to decide with the user at step 6.

## bench/score-defs.ts: a condition on one variant

`--check` takes conditions on a def: on every variant, on at least one (`some:`), or on the
variants that are loops (`loop:`). For eight defs the entry defun is itself printed as a loop
that makes one slice and calls the twin, so `loop:` does not tell it from the twin, and
host-app's tools/score/defs-keep.tsv says `some:tail=0 tail<=1 self<=1` for them. That
passes when the twin that runs the rounds starts to make a slice a step, as long as another
variant makes none. To catch it, a condition has to name the variant by its suffix, or the
entry must stop being printed as a loop.

## Cell reuse and @unsafe across modules

The Cell Reuse Pass is off for a unit that has an `@unsafe` def among the defs it emits (such
a def may use a record twice). With `--iface` a unit is one module, and the `@unsafe` defs of
the other modules are not seen: a module is rewritten although a def of another module, one it
calls or one that calls it, is `@unsafe`. The text pass had the same rule. A module fills only
records of its own types, so what it takes is an `@unsafe` def elsewhere that uses a record of
this module's type twice. To decide when the image is analysed as a whole: the interface can
say that a module has an `@unsafe` def, but a module emitted earlier cannot know of one
emitted later.

## Whole-program emission: a type only under a function type

A whole-program emission defines the data types under the argument and result types of the
public functions (`reachTy`, src/lower/heads.ts). A function type in the IR keeps no domain
and no result, so a type that a public signature names only there (`f: K.R -> Nat`) is not
defined when the code neither makes nor reads it.
