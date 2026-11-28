# The emitter after the redesign: what to put in order

Status: a review and proposed order. The directory cleanup in S6 is complete.

The design is settled: one whole-image analysis, by-value evaluation, an IR of two
phases, passes on the IR, one printer. This document says what the code and the Lisp
it writes look like now, where they are untidy, and an order to tidy them in.

Two rules for the work:

- No step changes what a program computes. The checks are the unit tests, `test.sh`,
  the 74 cores, the BendHub sweep and the image benchmark.
- A step that changes the Lisp text cannot use the byte-for-byte gate. A step that
  only moves TypeScript must leave the Lisp byte for byte the same.

## 1. The Lisp it writes

Measured on the image of host-app without the Unicode tables (82 files, 5.6 MB;
`/tmp/rf2/shapes.py` is the script).

| Top-level form | Count | Bytes |
|---|---:|---:|
| `defun` | 11,417 | 2,614,522 |
| `declaim ftype` | 11,358 | 1,092,586 |
| `defpackage` | 82 | 178,079 |
| `declaim inline` | 5,647 | 169,124 |
| `defstruct` | 1,344 | 152,545 |

The text is indented, one binding or clause a line.

### L1. A def says its types twice

Each def is a `declaim ftype`, an origin comment, a `defun`, and a `declare type` of
the same parameter types inside it. The ftype forms are one fifth of the text.

```lisp
(declaim (ftype (function (bend-nat list) (values list &optional)) $without))
;; bend: without .../agenda/core.bend:163
(defun $without ($0 $1)
  (declare (type bend-nat $0) (type list $1))
  ...
```

Proposal: one defining macro in the runtime, which expands to exactly these forms.

```lisp
(defbend $without ((k bend-nat) (items list)) list
  ...
```

The macro is the one place that knows the shape of a def (ftype, inline, the result
written `*` by the tail pass, the public wrapper and its arena). `emit-cl.ts` writes
those by hand today in about 30 template lines.

### L2. A loop is written with `prog`, `go` and `psetq` each time

686 loops. The two ends of a round are fixed texts:

| Text | Count |
|---|---:|
| `(cl:progn (cl:psetq $0 a $1 b) (cl:go :loop))` | 503 |
| `(cl:progn (cl:setq $r x) (cl:go :unwind))` | 513 |
| `(cl:push v $k)` one line a saved value, `(cl:pop $k)` one a value | 550 / 589 |

Proposal: the loop skeletons become runtime macros (`bend-loop` with `(again a b)`
and `(done x)`; the frame loop with `(save ...)` and `(resume ...)`). The expansion
is the text of today, so SBCL compiles the same code. The printer then writes what
the IR says (a `Jump`, an end, a frame) and not how SBCL wants it spelled.

### L3. Parameters are `$0 $1` and are renamed on entry

3,460 `let` bindings only give a variable another name, most of them
`(_k_0 $0) (_items_0 $1)` at the head of a body. A loop needs the slots it assigns;
a def that is no loop does not. Proposal: a def's parameters carry their source
names; only a loop keeps slots, inside its macro.

### L4. Forms a reader would write shorter

| Form | Count |
|---|---:|
| `cond` of one test and `t` (an `if`) | 4,577 |
| `let*` of one binding (a `let`) | 2,979 |
| a `let*` whose body is a `let*` (one `let*`) | 579 |
| `(values x)` | 34 |

These are printer rules, each small. They come last: they touch every def and gain
only readability.

### L5. Names

Twin suffixes: `$sN` 1,018, `$mv` 782, `$curN` 84, `$st` 9, `$r` 9, `$sufN` 5,
`$tpNrN` 1. No name is over 60 characters. `cl:` is written on every special form
the loops use. Not proposed for change, except that the macros of L2 remove most
`cl:` prefixes.

### What stays

The arithmetic templates (`(logand #xFFFFFFFF (+ a b))`, `nat-chk`, the divide with
its zero test) are short and SBCL reads their types from them. A macro per operation
would hide nothing and save little. The 31 dead "divisor is 0" arms of a literal
divisor (see `ir-pass-backlog.md`) could go with a fold in the template, as a
separate small step.

## 2. The emitter's own structure

`src/` is 11,700 lines: `emit-cl.ts` 1,238, `pass/` 3,888 in 17 files, `lower/`
2,128, `codegen/` 1,043, `frontend/` 1,001, `ir/` 863, `runtime/` 827, `opt/` 199.

### S1. `emit-cl.ts` is the pipeline, the wiring of every pass, and a printer

Its `emitCl` runs 18 stages in one function of 700 lines. Five stages (sink,
products, cursors, sums, bounded) have the same wiring written out each time: run
the pass, store each new body in `headOf(id).values`, and register the twins through
`C.FL.ids.set`, `C.FL.taken.add`, `headTwin`, `TWINS_OF` and `twinIns`. That block
of about 12 lines is there four times (570-581, 604-615, 633-644, 657-666).
`writeUnit` (753-988) then builds `defstruct`, `deftype`, `defpackage`, the public
wrappers and the file layout from template strings.

Proposal:

- A pass has one interface: it takes the unit and returns the bodies it changed, the
  twins it made, and its report lines. One function applies that result.
- The pipeline is a list of passes, each with its name, its switch and what it needs
  before it. `emitCl` walks the list.
- `writeUnit` goes to `codegen/`, and with L1 most of its templates go into the
  runtime macro.

### S2. Where the value phase is lowered is hidden

`valuesOf` lowers a def to the value phase and runs the value passes the first time
someone asks, memoised. It lives in `lower/dup-check.ts` (525 lines, whose name says
"duplicate check"). `VALUE_PASSES` holds one pass (`rebuild`). Proposal: lowering is
a named stage of the pipeline; `dup-check.ts` keeps only the duplicate check.

### S3. State that crosses stages sits in module tables

About a dozen fields of the context `C` and several module-level tables are written
by one stage and read by a later one: `ON_STACK` (bounded, read by inline and
loops), `INLINE` (inline, written again by reuse, read by the printer),
`PAIR_TWIN_KINDS`, `LITS_TABLES`, `FWD_USED`, `REUSED`, `NO_INLINE`. The dead
`DEFPARAMS` table was removed. Tests read `PAIRS_REPORT` and `REUSE_REPORT`.
Four tables are never cleared: `TPL`,
`ALONE`, `TEMPLATES` and the node-keyed weak maps (these are caches, so that may be
right, but nothing says so).

Proposal: what a pass decides about a def is a field of the `Def` (`onStack`,
`inline`, `twinKind`), validated and dumped like the rest; what belongs to a unit is
a field of the `Unit`.

### S4. Helpers written more than once

`ir/node.ts` has the shared walkers (`children`, `withChildren`, `reads`, `uses`,
`readsVar`, `freeVars`, `subst`, `clone`, `fresh`). Beside them:

| Job | Copies |
|---|---|
| the ends of a body, or a map over them | 8: `tails.ts` `last`+`ends`, `twin.ts` `mapTails`, `reuse.ts` `mapEnds`, `loops.ts` `mapEnds` and `ends`, `products.ts:232`, `reuse.ts:98`, the printer's `showTail` |
| "does this body jump / call itself / hold a node that ..." | `hasJump` ×3, `selfCalls`, `callsDef`, `any`, `some` |
| look through `Let`/`BindValues` around a node | no helper; about 15 sites write the case out |
| is this node at hand / cheap / without failure | `ground`, `bare`, `atHand`, `idle`, `atomic`, `cheapSx` |
| a fresh def name and its registration | no helper; written in 5 places |
| count the reads of a variable | `loops.ts:482` is `uses` of `node.ts` |

The copies of "ends" differ in which forms they look through (a `Match`, an `:if`,
a `the`, a `BindValues`): several review findings of the last weeks were one copy
that did not know a form another did. Proposal: one `ends`/`mapEnds` in `node.ts`
with the set of forms as its one definition; one `through`; one `find`; one
`freshDef`.

### S5. Lisp text outside the printer

Beyond `writeUnit`: the host entry and exit of `dup-check.ts` (6 lines), the literal
tests and tables of `match.ts` (4 lines). The printer’s `FWD_PROG` is in
`codegen/print-frames.ts`.
The operation templates are data, in two places: `CL_OPERATIONS` (90 entries),
`CL_OPTIMIZED` (7 types) and the `PAIR_VALUES`/`CUR_FORMS` tables of `to-values.ts`.
They are spliced by two functions called `tpl` (`emit-cl.ts:125` on text,
`codegen/form.ts:19` on forms). Proposal: one template table in `codegen/`, one
`tpl`.

### S6. Leftovers

The Lisp-form reader is in `src/codegen/lisp-forms.ts`; the strictness analysis
is in `src/pass/form-strictness.ts`. The buffer runtime is in
`src/codegen/forward-string-runtime.ts`. Frame layout lives in `src/codegen/print-frames.ts`,
and the call-head classifier lives in `src/pass/loops.ts`.

## 3. An order

Each step is one branch, checked and merged alone.

| Step | What | Lisp text | Risk |
|---|---|---|---|
| 1 | S4: one `ends`/`mapEnds`, `through`, `find`, `freshDef`; delete the copies | the same | low, but the copies differ: each difference is decided and tested |
| 2 | S3 + S6: decisions into `Def`/`Unit` fields; dead tables and `src/opt` removed | the same | low |
| 3 | S1 + S2: the pass interface, the pipeline as a list, lowering as a stage | the same | medium: order and fixpoints must stay |
| 4 | L1: `defbend`, and `writeUnit` into `codegen/` | changes; expansion the same | medium |
| 5 | L2 + L3: loop macros, source names for parameters | changes; expansion the same | medium: the frame loop has many shapes |
| 6 | L4: `if`, `let`, merged `let*` | changes | low |
| 7 | S5: one template table | the same | low |

Steps 1 to 3 make 4 to 6 small: after them the printer and the wiring are each in
one place.

For steps 4 and 5 there is a strong check besides the values: `macroexpand-all` of
the new text against the old text of the same def must be equal as forms. That is
the byte-for-byte gate moved one level down.

## 4. Questions for the decision

1. Macros in the runtime (L1, L2): the emitted files then depend on the runtime's
   macros at compile time, and a reader of a `.lisp` file must know them. The other
   way keeps today's expanded text and only tidies it (L3, L4).
2. Step order: the structure first (1-3) and the Lisp after, as above, or the Lisp
   first because it is what is seen.
3. Public names of the macros and of a def's parameters are part of what a host
   developer reads in a backtrace. `$0` is ugly but stable; source names change when
   the Bend source renames a parameter.

## Status

Steps 1 to 3 (structure) and step 4 are done. A def is written as one form of the runtime's macro:

```lisp
;; bend: without core.bend:163
(defbend $without (($0 bend-nat) ($1 list)) list
  body)
(defbend ($f :inline) ((x t)) (values a b) body)   ; :inline :kept for a def expanded only where named
(defbend $g ((x t)) * body)                        ; result not declared
```

It expands to the ftype declaim, the defun and the inline declaims that were written out before, and adds no
declaration of its own; `src/codegen/expand-defbend.ts` gives the old text back and a test holds it to
`macroexpand-1`. `src/codegen/def-text.ts` is the one reader of a def's text (the origin map, the score
scripts, the tests). On host-app's image the Lisp text went from 19.0 MB to 14.5 MB and the fasls from
61.5 MB to 60.7 MB; compile time, compiler notes and the per-def and per-pass tables are the same.

Steps 5 to 7 are done as well.

- Step 5: a loop is one of four runtime forms, `tail-loop`, `collect-loop`, `buffer-loop` and `frame-loop`; inside them `again`, `done`, `collect`, `put-char`, `put-string`, `save`, `resume`, `yield` and `yield-values` are local macros on the symbols the form itself spells, found in operator position. A one-arm loop's slots are its parameters under their source names; it keeps numbered slots when a closure reads a parameter, a binding has a parameter's name, or a call site saves one (`src/codegen/loop-slots.ts`). `defbend` declares every parameter's type; a loop of several arms is marked `:shared-slots`.
- Step 6: `src/codegen/print-layout.ts` is the one place that decides layout, by structure and without a line width; `src/codegen/tidy.ts` writes a two-clause `cond` as `if`, merges nested `let*` and writes a single binding as `let`. A def's origin is in its head, `(:from "<Bend name>" "<module id>:<line>")`, with `:entry` and `(:twin ...)`; no comment line and no absolute path is written. The rules are in AGENTS.md, "Code style".
- Step 7: the operation templates and their two splicers are `src/codegen/templates.ts`.
- After step 7: the `notinline` declarations of a def are computed from the calls in its IR (`barredCallsIn` in `src/codegen/print-def.ts`), not from its printed text.

The three questions of section 4 were decided: runtime macros; the structure first; parameters under their source names in the `_k_0` spelling the bodies already use.
