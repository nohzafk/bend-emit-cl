# IR Design, Pass Pipeline & Whole-Image Architecture

This document describes the compiler architecture of `bend-emit-cl`: how checked Bend 2 terms enter the emitter, how the two-phase typed IR represents them, why the optimization passes run in their current order, how `--image` emits an entire multi-module image at once, and how the printer produces structured Common Lisp.

For individual optimization passes and data representations, see [Optimization Techniques & Data Representations](optimizations.md). For memory management and arenas, see [Memory Model & Arenas](memory.md).

---

## 1. Compiling Checked `HTerm` ASTs Directly

Rather than maintaining a parallel Bend parser or translating Bend's JavaScript output back into Lisp, [`src/emit-cl.ts`](../src/emit-cl.ts) invokes Bend 2's own loader (`Bend.book_load` for a standalone core, or `imageLoad` for a whole image) and type checker (`Bend.book_valid`) from Bend's own [`vendor/bend/bend2/bend.ts`](../vendor/bend/bend2/bend.ts) (fetched at the commit `BEND_SOURCE` pins), then walks the checked `Book` (`HTerm` AST) directly.

This gives the backend three properties by construction:

1. **Erasure comes from the type checker**: dependent types, proofs, and `Quant = None` (`0`-use) parameters are stripped cleanly (`dom_live`, `fun_live`, `let_live`) without guessing arities or hardcoding `Base` signatures.
2. **Exact type context at every AST node**: lowering reads checked term types (`ty_adt`, `ty_erased_wnf`), allowing unboxed primitives (`Nat`, `U32`, `F32`, `Bool`) and native containers (`List`, `String`, `Sigma`, `Array`) to lower directly.
3. **No foreign lowering artifacts**: there are no JavaScript trampolines, `>>> 0` coercions, or UTF-16 string slicing idioms to undo.

### Admission checks and reachability

Before lowering, `emitCl` runs pure-core admission checks:

- Any nonzero `TODO` hole count in the checked book aborts compilation, even if unreachable.
- Live calls to FFI/foreign definitions (`tld.i !== undefined`) abort compilation.
- Live calls to unfilled `law` obligations (`t.$ === "Law"`) abort explicitly (`bend-emit-cl: a live call into the law ...`).
- Public exports exclude top-level `IO` functions (`isIOType`).
- Reachability (`file_book` in [`src/frontend/reach.ts`](../src/frontend/reach.ts)) starts from the entry module's public entrypoints and public ADT constructors (or from every manifest module's entrypoints and Base in `--image` mode), following references across imports unless the emitter implements the target as an intrinsic.
- `@unsafe` definitions are checked by `dup_check` ([`src/lower/dup-check.ts`](../src/lower/dup-check.ts)): any non-Base `@unsafe` def that may use a non-`Data` value (`is Type` record, `Array`, function, or non-`Data` type parameter) more than once on a path is refused at emit time. Base defs that break this rule (such as `Array.fork`) are emitted as stubs that signal if called, so Base still compiles.

Reachable definitions are ordered in topological post-order (callees before callers, keeping mutual tail-loop SCCs together) so SBCL sees `(declaim (inline ...))` leaf helpers before the loops that call them.

---

## 2. Evaluation Semantics: By Value, Nothing Untaken Computed

Early versions of `bend-emit-cl` tried to preserve call-by-need laziness via runtime thunks (`make-bthunk` / `bforce`) and strictness analysis, accumulating 13 ad-hoc rules and hundreds of thunk sites. A review of Bend 2's own execution model settled a single principle:

- **Bend 2's compiled lanes are strict.** Both `bend file.bend` on an `IO` `main` (JavaScript) and `bend file.bend -o bin` (native C) evaluate arguments, `let` initializers, constructor fields, and loop round updates where they are written, and both share the `2^48 - 1` immediate `Nat` cap.
- **Only the checker's normalizer is by-need.** `bend file.bend` on a value-returning `main` runs the checker's normalizer, which holds `Nat` in unary with no cap and is documented by Bend as slow for real work.

`bend-emit-cl` therefore adopts the strict contract of Bend's compiled lanes:

> **The value is Bend's; where a limit is met may not be.** An expression is computed when control reaches it: every call argument, constructor field, read `let` binding, and next-round loop argument. Every parameter is a plain value declared at its type — the emitter generates no runtime thunks.

Control does *not* reach:
- an untaken `match` arm,
- the body of a function value (`lambda`) before it is called,
- the second operand of `Bool.and` / `Bool.or` once the first decides, or
- the untaken branch of `Bool.pick` (lowered to `if`).

The emitter may omit a computation whose result nothing reads — in particular, the **sink pass** ([`src/pass/sink.ts`](../src/pass/sink.ts)) moves a small helper's body into its call site with computed arguments placed at their single read — so Bend's idiomatic `match`-on-`Bool` helper functions still evaluate only the taken branch. It never computes an expression that control does not reach.

For legacy live-image compatibility, the runtime still defines `make-bthunk`, `bforce`, `bpass`, and `beager` with a load-time global unforced marker, though newly generated code never calls them.

---

## 3. The Two-Phase Typed IR

Earlier iterations of the compiler ran seven optimization passes (~3,900 lines) by printing Common Lisp, parsing the S-expressions back into text trees, rewriting them, and re-printing. That design lost variable identity, element types, and module ownership at every pass boundary and required re-emitting definitions across rounds.

The compiler now uses a two-phase typed tree IR in TypeScript ([`src/ir/node.ts`](../src/ir/node.ts), [`src/ir/types.ts`](../src/ir/types.ts), [`src/ir/validate.ts`](../src/ir/validate.ts), [`src/ir/dump.ts`](../src/ir/dump.ts)).

### Why a two-phase tree IR (alternatives rejected)

- **Shared text-rewriting utilities**: still loses variable objects, container element types, and module ownership; any pass must re-print before the next pass can see its changes.
- **Analyzing `HTerm` directly**: forces every pass to re-handle proofs, erased binders, HOAS closures, and unsaturated calls, and provides no place to store per-definition analysis metadata or twins.
- **SSA / ANF / basic blocks**: requires reconstructing nested Lisp syntax at print time, whereas `bend-emit-cl`'s transformations naturally operate on tree tail positions, `Match` arms, and local `Let` scopes. Low-level CFG/register work belongs to SBCL.
- **CL type strings or `HTerm` as IR types**: CL strings lose container element types and product components; `HTerm` contains HOAS closures that cannot be structurally compared or hashed without normalization.

### Core structures

- **`Unit`**: holds the current phase (`"values"` or `"machine"`), module table, `Def` table, `TypeD` data-type table, `CtorD` constructor table, single-constructor generic instantiations (`insts`), inline decisions, and variable counter.
- **`Def`**: holds typed `Param`s, return `Ty`, `values` body (retained across phases), `body` (machine body), loop-group membership, inline policy, origin metadata, module ownership, and pass flags (`anyResult`, `onStack`, `f32Work`, etc.).
- **`Ty`**: preserves scalars (`nat`, `u32`, `f32`, `char`, `bool`), strings (`str`, flat backing `bstr`, fixnum `idx`), lists with element types, arrays with element types, `Sigma` pairs with linear flags, ADTs with type arguments, function types, multi-value tuples (`values`), and `any` for polymorphic/erased positions. `tyOf` maps checked Bend types to IR `Ty`; `clTy` maps IR `Ty` to Common Lisp type specifiers.
- **`Var`**: unique object allocated per binding via `fresh`, carrying a unit-unique ID, a `Ty`, and a source name hint. References hold the `Var` object rather than a string, so source shadowing never confuses rewrites. Shared tree utilities (`children`, `withChildren`, `ends`, `mapEnds`, `uses`, `freeVars`, `subst`, `clone`) live in [`src/ir/node.ts`](../src/ir/node.ts).

### Value phase vs. Machine phase

| Phase | Purpose | Key nodes & invariants |
|---|---|---|
| **Value phase** (`"values"`) | Erased, typed Bend semantics for calling-convention and algebraic passes | `Var`, `Lit`, `Prim`, `Fail`, `Call`, `Apply`, `Lam`, `Let`, `Make`, `Match` (binds `self` and pattern fields directly), `Jump` (tail call inside a loop SCC), plus `Values` / `BindValues` for multi-value twins. No explicit field loads, loops, frames, or mutation. |
| **Machine phase** (`"machine"`) | Explicit evaluation, memory reads, control loops, and in-place writes for printing | Adds `Field` (explicit struct/cons/array/pair reads), `Loop` (plain tail loops, forward string `buffer`, `frame` loops, forward-linked `cells` loops), and `Fill` (in-place `setf` record reuse). Machine `Match` arms bind no pattern fields; field reads are explicit `Let` bindings placed only where needed. |

### Validation and debugging hooks

- **`validate` ([`src/ir/validate.ts`](../src/ir/validate.ts))**: runs via `unitCheck` after machine lowering, after loop formation, and after record reuse. Verifies phase restrictions (`MACHINE_ONLY` nodes), unique variable IDs, lexical scoping, known call targets and arities, single- vs. multi-value matching, `Jump` tail-position validity (never jumping out of a lambda), frame/buffer/cell invariants, and `tyFits` type compatibility at reads, calls, bindings, and constructor fields. (Linearity of non-`Data` values is checked earlier on Bend terms by `dup_check`.)
- **`BEND_EMIT_IR_CHECK=stats`**: reports IR table sizes and, when set, parses printed node text back to compare against `formOf`.
- **`BEND_EMIT_IR_DUMP=<path>`**: appends unversioned S-expression snapshots (`src/ir/dump.ts`) of each lowered definition (parameter modes, pre-pass/post-pass value body, and machine body).
- **`BEND_EMIT_INLINE_LOG=<path>`**: logs per-definition IR weights, expansion sizes, and inline decisions.

---

## 4. Pass Pipeline & Ordering Rationale

[`src/pipeline.ts`](../src/pipeline.ts) defines `PIPELINE` as a single ordered table of 16 stages:

```text
1.  lower-values       HTerm -> value-phase IR + rebuild pass (src/pass/rebuild.ts)
2.  tables             Turn a binary-search tree of defs over a U32 into vectors its root searches (src/pass/tables.ts) [BEND_EMIT_TABLES=0]
3.  loop               Merge eligible mutual tail-call SCCs into single-def loops (src/pass/merge.ts)
4.  strictness-budget  Value-phase parameter demand analysis (src/pass/strict.ts)
5.  sink               Inline small helpers & sink computed args to single reads (src/pass/sink.ts)   [BEND_EMIT_SINK=0]
6.  pairs              Unbox Sigma pairs & single-ctor Data records via cl:values (src/pass/products.ts)
7.  peel               Split string walkers/readers into (base, idx, end) cursors (src/pass/cursor.ts)
8.  sums               Split sum-typed loop states into (tag, slots...) (src/pass/sums.ts)           [BEND_EMIT_SUMS=0]
9.  frames (bounded)   Generate stack-recursive $st twins for literal fuel <= 256 (src/pass/bounded.ts) [BEND_EMIT_BOUNDED=0]
10. inline             Decide global :inline and per-round :kept by IR weight (src/pass/inline.ts)
11. lower-machine      Value IR -> machine IR, explicit Field reads, f32Work, Bool.pick -> if
12. check              Validate machine-phase Unit (src/ir/validate.ts)
13. fwd/build/frames   Form forward string buffers, reverse builders, heap frames & list cell loops (src/pass/loops.ts)
14. reuse              In-place Fill for linear is Type records + $r maker twins (src/pass/reuse.ts)
15. tails              Widen ftype result to * on CPS / tail-call cycles (src/pass/tails.ts)
16. render             Print each Def once via showDef + tidy + print-layout (src/codegen/)
```

### Why the passes are ordered this way

The pass family split — **calling-convention specialization (`P`: `pairs`, `peel`, `sums`) on the value phase BEFORE machine lowering and continuation/loop lowering (`R`: `fwd`, `build`, `frames`, `reuse`) on the machine phase** — was chosen deliberately over running `R` before `P`:

1. **Most irregular shapes go last.** Machine loop forms (`frame-loop`, `buffer-loop`, `collect-loop`, `Fill`) have complex control-flow skeletons that only the printer needs to understand. Calling-convention twins only introduce extra parameters and `Values`/`BindValues`, which machine lowering and `loops.ts` handle uniformly. Putting `R` before `P` would force `products`, `cursor`, and `sums` to understand every loop skeleton (the exact coupling the old text-pass pipeline suffered from).
2. **`merge` runs right after value lowering.** Merging a mutual tail-call SCC (such as Base's `String.starts_with.go` / `.if`) into a single definition's loop unlocks single-def passes (`pairs`, `peel`, `sums`, `build`).
3. **`sink` precedes `pairs`/`peel`/`sums`/`inline`.** Sinking small helper bodies exposes tail self-calls (creating new loops) and removes intermediate calls before calling-convention and inline weight analyses run.
4. **`pairs -> peel -> sums` chain cleanly.** `cursors` can specialize both original definitions and `pairs` twins; `sums` runs after `cursors` so cursor-specialized loops can also split sum states.
5. **Inlining runs on post-specialization value IR.** Weighing the value-phase IR body (including twins) decouples inline decisions from Lisp identifier lengths and eliminates multi-round re-emission.
6. **`tails` runs after `loops` and `reuse`.** Both loop formation and reuse twins create/modify machine-phase tail calls, so `tailsCl` runs last to mark any remaining non-self tail-call cycles and closure tail calls.

---

## 5. Whole-Image Emission (`--image`)

Standalone emission (`bend-emit-cl core.bend outdir`) bundles the runtime, reachable Base definitions, and every transitive import into one self-contained `.lisp` file and package.

For a host program that embeds dozens of proved Bend cores in one SBCL image (81 modules in the measured case), `bend-emit-cl --image <manifest> <outdir>` compiles the entire image in one run while emitting one `.lisp` file and Lisp package per Bend module, one file for `Base`, and a shared `runtime.lisp`.

### Why whole-image analysis replaced per-module interfaces (`--iface`)

Earlier versions emitted one module at a time using serialized interface files and export tables. Whole-image emission replaced that model and removed ~750 lines of interface machinery while speeding up real workloads (regex 1.25–1.6x faster, TOML 1.35x faster) because:
- Every optimization pass sees definitions across module boundaries (cross-module `cl:values` product/sum twins, cross-module string cursors, cross-module helper sinking and inlining).
- Host code still gets one Lisp package per Bend module with stable, un-prefixed local type and constructor names.
- All modules of an image are re-emitted together when any module changes.

### Ownership, names, and load order

- **Manifest validation (`manifestRead`, `imageLoad`)**: modules must be listed in topological load order (a module cannot import one listed after it), and no two output files (`runtime.lisp`, Base's file, `<id>.lisp`) or origin maps may collide case-insensitively. Package imports (`name@version/file.bend`) are read from `BEND_LIB` (default `~/.bend/lib`) without network fetching.
- **Ownership**:
  - A def, type, or constructor belongs to the module of its key (or `Base` if unprefixed).
  - A template instance (`~N`, e.g. `List.contains~3`) belongs to the first module in load order (Base first) whose traversal reaches it (`metFrom`), guaranteeing every referenced type is already loaded.
  - A pass-generated twin belongs to its original def's module and is printed immediately after it.
- **`importOnly` modules**: a manifest module with `"importOnly": true` contributes no public entries, so reachability starts only from the other modules' entries; its file holds the defs reached from them (and all its ADTs), and its `NAMES.json` `pubs` is empty. A module that host code calls by package must not set it.
- **Modules with `entries`**: a manifest module with `"entries": [names]` contributes as public entries only the defs it names, so its file holds the defs reached from those and from the other modules' entries. Of its ADTs only those in `C.FL.usedAdts` after the collection in `writeOutput` are written (reached by an emitted def, an emitted signature, another emitted ADT's fields, or named in `entries`); an ADT reached after its module's file was written stops the emit. A def that a loop takes (`:kept`) can lose that mark when the loop that took it is no longer reached.
- **Reachable Base by default (`--full-base` or `"full": true` opt-out)**: by default an image emits into `Base` only the Base defs and ADTs transitively reached by the manifest's modules (including ADTs referenced only in public signatures, module ADT fields, and `F32.read`), matching single-file emission. Pass `--full-base` (or `"full": true` under `base`) to emit every runnable non-IO Base def and ADT even if unreferenced.
- **Cross-module naming (`C.IMAGE` in [`src/codegen/naming.ts`](../src/codegen/naming.ts))**: internally, all defs share flat unique IDs (`name_id("$", key)`). When writing a module, `fnSym`, `ctorName`, and `typeName` emit bare symbols for the current module and `<package>::<sym>` for earlier modules. Thus two modules that both define a record `Out` each keep plain `out` in their own package.
- **Artifacts written**:
  - `runtime.lisp` (shared runtime in the manifest's runtime package, inheriting `--debug`),
  - Base's file and one `<id>.lisp` + `<id>.map.json` per module,
  - `NAMES.json` recording the runtime, Base, and every module's file, package, source (`"Base"`, `bend-lib:<path>`, or path relative to `NAMES.json`), and public function/constructor/type symbols — consumed by `test/conformance.ts --modules <dir>`.
- **Image-wide switches**: `HUGE_UNIT_DEFS` (3000) is counted per module; `--arena` applies image-wide (and turns cell reuse off); reaching any emitted `@unsafe` def from a manifest module disables cell reuse image-wide (Base `@unsafe` templates listed in `UNSAFE_TEMPLATES`, currently only `Array.get_unchecked`, do not disable reuse).

### Whole-image emission cost

Measured on a host application's 81-module image (~36,000 defs) with Bun 1.4.5 on Apple M3 Max (36 GB RAM):
- **Wall time**: ~7.3 s without `--report`, ~8.4 s with `--report`.
- **Live memory**: ~1.5 GB total (0.5 GB checked Bend book, 0.8 GB flattened terms, 0.2 GB two-phase IR); peak RSS is 4.4–4.8 GB due to JavaScriptCore heap headroom (`BUN_JSC_forceRAMSize` can cap peak RSS to ~2.6 GB at ~30% extra time).

---

## 6. Emitted Lisp Structure, Package Hygiene & Debuggability

### `defbend` and loop macros

Every emitted function is a single `defbend` macro form (defined in [`src/runtime/runtime.ts`](../src/runtime/runtime.ts)) rather than separate `declaim ftype`, comment, `defun`, and `declare type` forms. This reduced a host application's emitted Lisp text from 19.0 MB to 14.5 MB while expanding to the exact same SBCL declarations:

```lisp
(defbend ($without (:from "without" "agenda:163")) ((_k_0 bend-nat) (_items_0 list)) list
  ...)
(defbend ($helper :inline (:from "helper" "mod:12")) ((_x_0 t)) (values bend-u32 bend-u32)
  ...)
```

Header options record:
- `(:from "<bend name>" "<module id>:<line>")` — source origin (no comment lines and no absolute host paths),
- `:entry` on public host wrappers,
- `(:twin <base-def> "<what was done>")` on pass-generated twins,
- `:inline` (global) or `:inline :kept` (expanded only at loops declaring `(declare (inline ...))`),
- `:shared-slots` for multi-arm mutual loops,
- `*` as return type when `tails` widens a CPS/tail-call cycle.

Loops emit one of four runtime macros instead of raw `cl:prog`/`cl:psetq`/`cl:go` boilerplate:
- `tail-loop` (`again`, `done`) — plain self- or mutual tail loop,
- `collect-loop` (`collect`, `done`) — forward-linked `List` cell loop,
- `buffer-loop` (`put-char`, `put-string`, `again`, `done`) — forward string buffer loop,
- `frame-loop` (`save`, `resume`, `yield`, `yield-values`, `again`) — heap-allocated continuation frame loop.

Single-arm loops keep parameters under their source names (`_k_0`) unless a closure captures a parameter, a local binding collides with it, or a call site saves it ([`src/codegen/loop-slots.ts`](../src/codegen/loop-slots.ts)).

### Layout and tidying

All code formatting is centralized in two post-codegen passes:
- [`src/codegen/tidy.ts`](../src/codegen/tidy.ts) simplifies two-way `cond` into `if`, merges nested `let*`, collapses single-binding `let*` into `let`, and simplifies trivial `(values x)`.
- [`src/codegen/print-layout.ts`](../src/codegen/print-layout.ts) formats forms by AST structure with no line-width wrapping (fixed 2-space indentation, single-line non-block calls, no orphan closing parens, lines under 2,000 bytes).
- [`src/codegen/def-text.ts`](../src/codegen/def-text.ts) reads emitted definitions as S-expression forms rather than lines, and [`src/codegen/templates.ts`](../src/codegen/templates.ts) holds all primitive operation templates in one table.
- `barredCallsIn` ([`src/codegen/print-def.ts`](../src/codegen/print-def.ts)) computes `notinline` declarations directly from the IR call graph rather than scanning printed text.

### Common Lisp package hygiene

Common Lisp's default case-insensitive reader and SBCL's package-locked `COMMON-LISP` require explicit symbol sanitization ([`src/codegen/naming.ts`](../src/codegen/naming.ts), [`src/codegen/locked-symbols.ts`](../src/codegen/locked-symbols.ts)):
- **Collision avoidance**: constructors, makers, predicates, singletons, and accessors are checked against ANSI `CL` locked symbols and runtime helpers, disambiguated with module stems, `bend-*`, or numbered suffixes, with `(:shadow ...)` emitted on `(defpackage ...)` when required.
- **Slot disambiguation (`clSlotSym`)**: fields named `p` (colliding with `<ctor>-p`) or CL locked symbols receive `-slot`; fields already ending in `_slot` whose base collides receive an extra `-slot` (`p_slot` -> `p-slot-slot`), and case-colliding fields on the same constructor are rejected at emit time.
- **Sum types**: a multi-constructor ADT whose name matches one of its constructors emits `*-type` for the `deftype` union.
- **Public names**: `_` and `.` normalize to `-` (`clPublicSym`), with exact lowercase aliases exported when distinct and available.

### Debug builds (`--debug`) and backtraces

`--debug` changes only the optimize declarations from `(speed 3) (safety 1) (debug 0)` to `(speed 1) (safety 3) (debug 2)` (verified by `test/debug.test.ts` on every fixture). Every optimization pass runs identically, so failures reproduce in the same code with the same `<stem>.map.json`, while SBCL preserves call frames, records arguments, and checks every declared type at runtime. In `--image` mode, `runtime.lisp` defines `*debug-runtime*` and debug modules verify that marker at compile and load time.

[`src/backtrace.ts`](../src/backtrace.ts) reads `<stem>.map.json` files outside the Lisp image and annotates SBCL backtraces with `[bend: <def> <module>:<line>[, <variant>]]` (`--frames` filters to the error plus frames from mapped packages).
