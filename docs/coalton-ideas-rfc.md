# RFC — Optimization ideas borrowed from Coalton

- **Status:** Complete (Step 0 census — §8; Candidate 2a `Maybe<T>` niche — §9; Candidates 2c fieldless sums as fixnums and 4 sealing & load-time globals — §10; Candidate 1 `mono.ts` counted & deferred to backlog — §11)
- **Author:** Randall, with Antigravity
- **Decider:** Randall (open for per-candidate Step 1 scoreboard runs in §6)
- **Code baseline:** `bend-emit-cl` `52282f1` ([`src/emit-cl.ts`](../src/emit-cl.ts), [`src/pipeline.ts`](../src/pipeline.ts), [`src/ir/`](../src/ir), [`src/lower/`](../src/lower), [`src/pass/`](../src/pass), [`src/codegen/`](../src/codegen)) and `host-app`'s whole-image scoreboard ([`refactor-summary.md`](refactor-summary.md))

---

## Motivation

[Coalton](https://coalton-lang.github.io/) is a statically typed functional language embedded in Common Lisp. In [*Toward safe, flexible, and efficient software in Common Lisp*](https://www.youtube.com/watch?v=of92m4XNgrM), Robert Smith notes that Coalton is not only a type checker, it is also an optimizer that has "more freedom to optimize than Common Lisp does" before handing code to SBCL. Standard Common Lisp keeps an open world at run time: functions can be redefined, `defstruct` and CLOS classes can be extended, and generic dispatch pays for polymorphism unless the programmer writes brittle macros.

Rather than compiling Bend 2 to Coalton as an intermediate language (`Bend -> Coalton -> CL -> SBCL`), we should treat Coalton as a **reference checklist of static-compiler optimizations that pay off on top of SBCL**, and bring the best ones directly into `bend-emit-cl`:

- `bend-emit-cl` already sits at the same architectural layer as Coalton (`checked Bend 2 HTerm -> typed IR passes -> typed Common Lisp -> SBCL`).
- Bend 2 starts with stronger static invariants than Coalton's Hindley-Milner type system: dependent-type proof and `Quant = None` erasure, plus QTT linearity (`is Type` and `Array`).
- Keeping our own middle-end lets us add Coalton's **type monomorphization**, **structure sealing (`sb-ext:freeze-type`)**, and **data representation selection** (`newtype`, `enum`, niche `Maybe<T>`, typed struct layouts) without losing linear cell reuse ([`src/pass/reuse.ts`](../src/pass/reuse.ts)), multi-value product/sum/cursor unboxing ([`products.ts`](../src/pass/products.ts), [`sums.ts`](../src/pass/sums.ts), [`cursor.ts`](../src/pass/cursor.ts)), heap-frame/cell loops ([`loops.ts`](../src/pass/loops.ts)), or fast zero-dependency whole-image builds.

Every claim below separates **measured** numbers (with source) from **unmeasured** hypotheses to check before building.

---

## 1) Problem — Optimization Space Left on the Table Today

### 1.1 `0`-erased polymorphism and higher-order arguments degrade to `t`

Bend 2's checker (`def_inst` in [`vendor/bend/bend2/bend.ts`](../vendor/bend/bend2/bend.ts#L3853-L3889)) already specializes explicit compile-time `~` binders (`for ~T: Type`) into separate `Name~N` definitions.

By contrast, ordinary `0`-erased polymorphic definitions (`-A: Type`, `-B: Data` without `~`, such as `List.map`, `List.fold`, `Maybe.map`, `Maybe.bind`, `Result.map`) and parameterized ADTs (`Maybe(A)`, `Result(A, E)`, `Vec2(T)`, trie `Node(V)`) emit one unspecialized definition:

- **In `Unit` heads** ([`src/lower/heads.ts`](../src/lower/heads.ts#L151-L172)): erased type-parameter positions become `ANY` (`tyOf`), and [`clTypeOf`](../src/lower/emit.ts#L207-L250) lowers them to `t`. [`poly`](../src/lower/to-values.ts#L258-L263) only wraps the call site with a scalar return type when all type arguments are present.
- **In ADT structs** ([`typeForms`](../src/codegen/types.ts#L48-L98)): parameterized constructors emit one `defstruct` with `:type`-less (`t`) slots. ([`u.insts`](../src/lower/heads.ts#L121-L138) records field types of 1-constructor product ADTs up to depth 8, and only for [`src/pass/twin.ts`](../src/pass/twin.ts#L48) to split products.)

What this leaves on the table:

1. **Blocked unboxing across polymorphic boundaries:** [`products.ts`](../src/pass/products.ts), [`sums.ts`](../src/pass/sums.ts), and [`cursor.ts`](../src/pass/cursor.ts) cannot split `Sigma` pairs, `Data` records (`W64`), sum states, or `String` cursors through parameters or fields typed `ANY` (measured in §8: `691` polymorphic calls with concrete arguments in `bendhub-lib`, `84` in `host-app`'s `image`).
2. **Indirect closure calls (`funcall`):** Higher-order combinators (`List.fold`, `List.map`, `Maybe.bind`, `bind_pair`, `wf.then`) keep indirect `Apply` / `funcall` calls even when call sites pass a known `Ref` or small `Lam`. `sink` already eliminates 76.6% of HOF calls across BendHub (`1,459 → 342`), leaving `342` live HOF calls and `1,197` live `Apply` nodes in `bendhub-lib` (`43` / `39` in `image`).
3. **Untyped slots in parameterized `defstruct`s:** On 64-bit SBCL, `Nat`, `U32`, `Char`, `Bool`, and `single-float` (`F32`) are already immediate tagged values, so storing them in a `t` slot does not heap-box a float by itself. However, `t` slots miss SBCL raw untagged slot packing and force runtime `(the ...)` checks on slot reads at `safety 1` ([`ir-pass-backlog.md`](ir-pass-backlog.md#L96)); composite values (`W64`, nested `Maybe`, `Sigma`) do heap-box inside `t` slots. Step 0 (§8) found these `any` slots are nearly absent in `host-app` (`1` type, `17` Makes) and text/regex/crypto benchmarks (`0–3` Makes), but frequent in ML/tensor BendHub libraries (`74` package types, `2,178` Makes in `bendhub-lib`).

### 1.2 Uniform `defstruct` representation for every non-builtin ADT

Except for `CL_OPTIMIZED`, `WORDS`, and `RUNTIME_BUILTINS`, [`typeForms`](../src/codegen/types.ts#L11-L111) emits every constructor with fields as a `defstruct` and every nullary constructor as an empty `defstruct` + load-time `+ctor+` singleton.

Four findings appear in existing measurements and the Step 0 census (§8):

1. **`Maybe<T>` (`Some`) wrapper allocation (measured):** In [`ir-pass-backlog.md`](ir-pass-backlog.md#L240), `bench/regex` (20,000 short cases, `1,449 MB` total allocated) allocates **183 MB (12.6%)** purely in `Some` structs held inside persistent binary trie nodes. Because [`splitSums`](../src/pipeline.ts#L353-L360) skips `Maybe` and only rewrites loop state (not heap-stored fields), `Some` stays boxed everywhere it is stored in a `List`, `Array`, or ADT slot. Step 0 (§8) counted **1,255** concrete non-`Maybe` `Some` Makes in `image`, **2,175** in `markdown`, and **4,603** in `bendhub-lib` (vs only `0–3` nested `Maybe<Maybe<...>>`), with `67` constructors in `image` and `83` in `bendhub-lib` storing `Maybe` in fields.
2. **Single-field `is Data` wrappers (newtypes, measured in §8: narrow):** [`products.ts`](../src/pass/products.ts) unboxes local parameters and return values, while a 1-field `is Data` wrapper stored in `List<W>`, `Array<W>`, `Maybe<W>`, or another struct field still allocates a 1-slot `defstruct` per element. Step 0 found `0` such wrappers in all 6 benchmarks, `13` types (`163` Makes) in `image`, and `16` types (`155` Makes) across `bendhub-lib`.
3. **Pure fieldless sum types (enums, measured in §8: widespread):** A $K$-way fieldless ADT emits $K$ empty `defstruct`s, $K$ `defparameter` singletons, and `(eq x +ctor+)` chains instead of compact fixnums `(integer 0 (1- K))` and jump tables. Step 0 found `69` enum types (`165` Matches) in `image` and `93` enum types (`396` Matches) in `bendhub-lib`.
4. **Known cliff for bit-packing records `> 62` bits (measured):** Packing `W64{hi: U32, lo: U32}` into one `(unsigned-byte 64)` ran `16.8–18.4 ms` when every step inlined, but regressed to **`107.6 ms` and `403 MB` bignum allocation** (against `66.3 ms / 0 B` as two `U32` values) as soon as one call was not inlined ([`ir-pass-backlog.md`](ir-pass-backlog.md#L104-L129), [`refactor-summary.md`](refactor-summary.md#L117)). On 64-bit SBCL, unsigned fixnums stop at **62 bits** (`most-positive-fixnum = 2^62 - 1`). Any bit-packed representation must stay `<= 62` bits; Step 0 also showed `<= 62`-bit multi-field `Data` records are rare (`105` Makes in `image`, `0–4` in benchmarks, `40` across `bendhub-lib`).

### 1.3 Unsealed structures (`sb-ext:freeze-type`) and `defparameter` singletons

Neither [`typeForms`](../src/codegen/types.ts#L48-L109) nor [`src/runtime/runtime.ts`](../src/runtime/runtime.ts) emits `sb-ext:freeze-type`, so SBCL cannot rule out future `defstruct (:include ...)` subtypes when compiling `<ctor>-p` or narrowing exhaustive sum matches.

**Prior measurement ([`ir-pass-backlog.md`](ir-pass-backlog.md#L51-L55), [`refactor-summary.md`](refactor-summary.md#L115)):** Rewriting emitted Lisp on `host-app`'s image to add `sb-ext:freeze-type` to all 1,328 `defstruct`s measured **0.98 median wall time (0.91–1.10)**, and `sb-ext:define-load-time-global` on 549 singletons measured **0.99 (0.93–1.03)** — both within single-row timing noise. FASL size, compile time, and `speed 3` compiler notes were not recorded in that run.

---

## 2) Goals and Non-Goals

### Goals

- **G1. Measurable reduction in allocated bytes and wall time:** Recall [`memory-ideas.md`](memory-ideas.md#L25): *"The cost is the bytes a core allocates, not collecting them."* Every candidate must earn its complexity on `bench/` and `host-app`'s scoreboard ([`refactor-plan.md`](refactor-plan.md#L102-L113)).
- **G2. Semantic and diagnostic parity:** Preserve Bend 2's strict evaluation and limit promises ([`README.md`](../README.md), Scope & Constraints), `is Type` / `Array` linearity, `--debug` origin mapping (`<stem>.map.json`), and `--report` pass explanations.
- **G3. Host ABI and check-budget compatibility:** Keep `host-app`'s host interface intact (~680 exported symbol references and 13 `::` references across 81 modules; [`refactor-summary.md`](refactor-summary.md#L153)) and stay within `AGENTS.md` check budgets (`./check.sh` 2 min, `./test.sh` 10 min).

### Non-Goals

- Compiling Bend 2 to Coalton source code (§4.1).
- Stack allocation via `(declare (dynamic-extent ...))` (Coalton Slide 1). Already measured and rejected in [`memory-ideas.md`](memory-ideas.md#L55-L68): loop-carried thunks outlive stack frames, and `dynamic-extent` objects in tail calls keep stack frames alive and break constant-stack loops.
- Packing `> 62`-bit `is Data` records into `(unsigned-byte 64)` ([`ir-pass-backlog.md`](ir-pass-backlog.md#L104-L129)).
- A general typeclass-dictionary elimination pass (Bend 2 has no built-in typeclasses; explicit function-record dictionaries reduce to Candidate 1 + `products.ts`).

---

## 3) Proposed Approach — Four Coalton-Inspired Candidates

These four candidates sit cleanly inside the existing Value IR -> Machine IR -> Printer pipeline ([`PIPELINE`](../src/pipeline.ts#L519-L535), [`pass-pipeline-rfc.md`](pass-pipeline-rfc.md#L70-L97)). They are independent enough to prototype and benchmark one at a time.

```text
HTerm (Checked Book)
  │
  ▼  Value Phase (Unit)
  [Candidate 1: mono.ts — demand-driven type & HOF specialization]   (new, before sink)
  rebuild -> sink -> pairs -> peel -> sums -> frames -> inline
  │
  ▼  Machine Phase & Printing
  lower-machine -> fwd/build/frames -> reuse -> tails -> render / typeForms
  [Candidate 2: repr selection — niche Maybe, :transparent, :enum, <=62b pack]
  [Candidate 3: monomorphized parameterized defstructs (raw SBCL slots)]
  [Candidate 4: sb-ext:freeze-type + define-load-time-global]
  │
  ▼  .lisp -> SBCL (.fasl)
```

### Candidate 1: Demand-Driven Monomorphization & HOF Specialization (`src/pass/mono.ts`)

*Borrowed from Coalton's `(monomorphize)` and `(specialize)` directives (Slide 3).*

Rather than monomorphizing every polymorphic definition unconditionally (which bloats FASL size across 81 modules), specialize a `Def` on demand when a call site unlocks concrete downstream work:

1. **When to create a specialized twin (`$mono<N>`):**
   - **Type-driven:** A `0`-erased type parameter `T` is instantiated to a concrete `Ty` that unlocks representation or unboxing passes: `pair`, 1-constructor `is Data` struct, niche `Maybe<T>`, `String` (for `cursor.ts`), or a known scalar where the body performs polymorphic operations or matches.
   - **HOF-driven:** A function-typed parameter `f` receives a known top-level `Ref` (no runtime closure) or a small `Lam` (lifting captured free variables as extra twin parameters, turning `Apply(f, args)` into a direct `Call` eligible for `inline` / `sink` / `products`).
2. **Where it runs:** On the Value IR **before** `sink`, `pairs`, `peel`, `sums`, and `inline` ([`PIPELINE`](../src/pipeline.ts#L519-L535)), so every specialized twin immediately participates in sinking, product/cursor/sum splitting, and inlining.
3. **IR & origin plumbing:**
   - Re-use [`headTwin`](../src/lower/heads.ts#L143-L148) and [`subst`](../src/ir/node.ts) / `normal` ([`src/pass/normal.ts`](../src/pass/normal.ts)) to propagate concrete `Ty` annotations from the call's `HTerm` type arguments (`all`) down through `Let`, `Match`, `Make`, and `Call` nodes inside the twin.
   - Register `$mono...` in `ORIGIN_SUFFIXES` ([`src/codegen/origins.ts`](../src/codegen/origins.ts#L20-L44)) so both the emitted `defbend` header's `(:twin ...)` provenance and `--debug` backtraces (`<stem>.map.json`) resolve to the original Bend `def` and line.
   - Enforce a per-`Def` variant cap (e.g., 8) and a recursion-depth cutoff on polymorphic self-calls so polymorphic recursion cannot diverge.

*Sketch on `List.fold` with a `(W64, U32)` accumulator — today (boxed closure + boxed tuple accumulator per element):*

```lisp
(defbend ($list_fold (:from "List.fold" "base:1")) ((_xs_0 list) (_acc_0 t) (_f_0 function)) t
  (tail-loop (_xs_0 _acc_0)
    (if (null _xs_0) (done _acc_0) (again (cdr _xs_0) (funcall _f_0 (car _xs_0) _acc_0)))))
```

*After `mono` -> `products` -> `loops` (unboxed leaves, direct step call, 0 bytes allocated):*

```lisp
(defbend ($list_fold$mono0$s1r0x1r1$mv (:from "List.fold" "base:1") (:twin $list_fold "monomorphized, pair and record parameters split, pair and record result in values")) ((_xs_0 list) (_acc_hi_0 bend-u32) (_acc_lo_0 bend-u32) (_acc_n_0 bend-u32)) (values bend-u32 bend-u32 bend-u32)
  (tail-loop (_xs_0 _acc_hi_0 _acc_lo_0 _acc_n_0)
    (if (null _xs_0)
      (done (values _acc_hi_0 _acc_lo_0 _acc_n_0))
      (multiple-value-bind (
          _nhi_0
          _nlo_0
          _nn_0)
        ($step (the bend-u32 (car _xs_0)) _acc_hi_0 _acc_lo_0 _acc_n_0)
        (again (cdr _xs_0) _nhi_0 _nlo_0 _nn_0)))))
```

### Candidate 2: Data Representation Selection (`repr` equivalents)

*Borrowed from Coalton's `repr :transparent`, `repr :enum`, and unboxed/niche value layouts.*

#### 2a. Niche / Unboxed `Maybe<T>` (targeting `regex`'s 183 MB `Some` allocation)

Two implementation options have materially different host-ABI impact:

- **Option 2a-i (Internal representation for non-`Maybe`, non-`any` `T`):** Keep `bend-none` / `bend-some` structs at public host boundaries and inside polymorphic `t` slots; lower `Maybe<T>` inside non-exported structs/defs with concrete non-`Maybe` `T` to a sentinel `+bend-none+` + unboxed `x` (`if (eq m +bend-none+) ...`). Step 0 (§8.2) showed `regex`'s 14 `Maybe`-holding constructors (`TNode`, `TRep`, `Frame`, etc.) and `markdown`'s (`Ref`, `Lt`) are **already monomorphic ADTs with concrete `Maybe<T>` fields**, so Option 2a-i reaches `regex`'s `TNode` directly; polymorphic `List<Maybe<T>>` callers (`List.replicate`, `List.set`) still need Candidate 1 or Option 2a-ii.
- **Option 2a-ii (Universal niche representation):**
  - `None` is a single sentinel struct `+bend-none+` (`defstruct bend-none`).
  - For any `T` whose static IR type is **known non-`Maybe` and non-`any`**, `Some(x)` lowers directly to `x` (**0 bytes allocated**) and matching `Some{value}` binds `value = m` directly.
  - Only when `T` is itself `Maybe<...>` or `any` (could hold `+bend-none+`) does `Some(x)` check `(if (bend-none-p x) (make-bend-some x) x)` (or wrap in `%bend-some` when nested `Maybe<Maybe<...>>`).
  - Exported host helpers preserve compatibility where possible: `(deftype bend-some () '(not bend-none))` (or a predicate check), `(defun bend-some-p (x) (not (bend-none-p x)))`, and `bend-some-value` unwrapping `%bend-some` if present else returning `x`.
  - **Crucial ABI check needed:** Across the 85 hand-written Lisp files in `host-app/harness/`, Step 0 counted `bend-some-p` (28 hits), `bend-some-value` (30 hits), `make-bend-some` (22 hits), `+none+` (31 hits), and `0` hits for `bend-none-p`/`none-p` (including `etypecase` on `bend-some-value` and mutants in `harness/test/mutants.lisp`). If any host code tests `(typep x 'bend-some)` or calls `make-bend-some` expecting a distinct struct wrapper around a non-`Maybe` value, Option 2a-ii needs host-side verification or Option 2a-i instead.

#### 2b. Transparent Single-Field `is Data` Wrappers (`repr :transparent`)

A non-recursive, single-constructor `is Data` ADT with exactly one live field (e.g., `type UserId { Mk(id: U32) }`) erases at runtime to its field's representation:

- `Make(Mk, x) -> x`, `Field(Mk.id, v) -> v`, and single-arm `Match` binds the scrutinee directly.
- Unlike [`products.ts`](../src/pass/products.ts) (which only unboxes function signatures), this eliminates the `defstruct` allocation inside `List<UserId>`, `Array<UserId>`, `Maybe<UserId>`, and ADT fields too.
- Public host boundaries either keep a thin `defstruct` conversion or export `(deftype user-id () 'bend-u32)` with inline identity constructor/accessor shims if `host-app` permits.

#### 2c. Pure Fieldless Sum Types as Fixnum Enums (`repr :enum`) & `<= 62`-bit Packed Data

- **Enums:** An ADT whose constructors all have zero live fields (and is not `Bool` or a host-ABI-pinned builtin unless checked) lowers to fixnums `0, 1, ..., K - 1` with `(deftype <adt> () '(integer 0 ,(1- K)))` and `defconstant` / `define-load-time-global` constructor aliases. This drops $K$ `defstruct` definitions and $K$ globals, and lets SBCL emit jump tables for `Match` (`case` / `(= x k)` chains).
- **Narrow `<= 62`-bit packing:** Only `is Data` records whose fields pack strictly within 62 bits (e.g., two `U16`/bounded `Bool` + `U32` flags, *never* `W64`) are eligible to pack into a single `(unsigned-byte 62)` fixnum via `(dpb ...)` / `(ldb ...)` when Step 0 shows a hot allocation site.

### Candidate 3: Monomorphized Parameterized `defstruct` Layouts (ML/Tensor Scope)

When a parameterized ADT `Foo<T1, ...>` has `any`-typed fields in its unspecialized `defstruct` (`stelliferous`'s `Tree`, `State`, `Tensor`, `Division` or `bendtorch`'s `PA` in §8.2) and is instantiated at concrete scalar, niche, or small-product types, emit specialized struct layouts (`tensor$f32`, `tree$u32`) with concrete slot `:type` declarations (`bend-u32`, `bend-nat`, `single-float`):

- On SBCL, `:type single-float` and `:type (unsigned-byte 32)` slots in `defstruct` use raw unboxed slot storage (`dsd-raw-type`), eliminating tagged-slot indirection and removing `(the <ty> (foo-slot x))` runtime checks on every read at `safety 1` ([`ir-pass-backlog.md`](ir-pass-backlog.md#L96)).
- Step 0 (§8.2) showed this candidate is **not needed** for `host-app` (`1` type, `17` Makes) or the 6 text/regex/hash/crypto benchmarks (`0–3` Makes), so it is deferred unless targeting ML/tensor BendHub workloads (`74` package types, `2,178` Makes in `bendhub-lib`).

### Candidate 4: Selective Structure Sealing (`sb-ext:freeze-type`) & Load-Time Globals

*Borrowed from Coalton's structure sealing (Slide 1).*

- Emit `#+sbcl (declaim (sb-ext:freeze-type <ctr-sym> ...))` after closed ADT `defstruct` and `deftype` definitions in [`typeForms`](../src/codegen/types.ts#L48-L109), under `--debug` too: `--debug` changes the policy lines of the output and nothing else (decided in §10.1).
- Re-test `sb-ext:define-load-time-global` for nullary `+ctor+` singletons ([`ir-pass-backlog.md`](ir-pass-backlog.md#L55)).
- Unlike the earlier informal run, measure the full scoreboard tuple: wall time (alternating runs), **FASL size**, **SBCL compile time**, and **`speed 3` compiler notes** (specifically checking whether sealing eliminates notes in sum-type `Match` arms).

---

## 4) Alternatives Considered

### 4.1 Compile Bend 2 to Coalton (`Bend -> Coalton -> CL -> SBCL`)

Rejected for five concrete engineering reasons:

1. **Type-system impedance mismatch (Dependent Types -> Hindley-Milner):** Bend 2 has full dependent types erased via QTT (`Quant = None`). Programs whose branch return types depend on matched values or indexed types fail HM inference in Coalton unless wrapped in unchecked `lisp` escape blocks, losing the static types we wanted Coalton for.
2. **Loss of `is Type` in-place cell reuse ([`reuse.ts`](../src/pass/reuse.ts)):** Coalton has no affine/linear types; its ADTs are immutable/shared, sacrificing in-place slot reuse (which cut `bend-kit-json` round-trip allocation from `289 MB` to `148 MB`, [`memory-ideas.md`](memory-ideas.md#L98)).
3. **Loss of `cl:values` unboxing and currying overhead:** Coalton functions return single values and represent higher-order functions with `FUNCTION-ENTRY` arity wrappers. `bend-emit-cl`'s [`products.ts`](../src/pass/products.ts), [`sums.ts`](../src/pass/sums.ts), and [`cursor.ts`](../src/pass/cursor.ts) rely on SBCL multiple values (`cl:values`) to pass nested products, `(tag, fields...)` loop states, and `(base, idx, end)` string cursors at 0 bytes allocated.
4. **Loss of Bend-specific control-flow passes:** Coalton does not provide [`loops.ts`](../src/pass/loops.ts) heap-frame / forward-linked `List` TRMC lowering, [`sink.ts`](../src/pass/sink.ts) demand-driven sinking (preserving Bend's `Nat` cap and untaken-branch semantics), or [`tails.ts`](../src/pass/tails.ts) CPS tail-call `ftype` widening.
5. **Build-time and dependency cost:** `host-app` builds 83 modules under a strict 2-minute `./check.sh` budget (`AGENTS.md`); loading and running Coalton's type checker and compiler over 37,949 generated functions duplicates frontend checking Bend 2 already completed.

### 4.2 Hybrid Pipeline: Coalton for Numeric/Generic Cores, Raw CL for the Rest

**Worst-of-both-worlds trap:** Splitting the emitter into two backends breaks whole-image optimization (`--image`, which already proved essential in [`emit-shape-rfc.md`](emit-shape-rfc.md#L81-L90)), duplicates `host_in` / `host_out` and `Nat` / `F32` / `String` runtime semantics across two representations, and doubles the maintenance surface targeting the exact same SBCL backend.

### 4.3 Source-Level Bend `~` Templates Everywhere

Using Bend 2's built-in `~` binders (`for ~T`) in user code avoids emitter changes, but:
- It cannot optimize `Base` or the 158 pure BendHub packages without forking them.
- `~` only specializes `Def`s; it provides none of Candidate 2 (`Maybe` niche, `:transparent`, `:enum`), Candidate 3 (raw `defstruct` slots), or Candidate 4 (`freeze-type`).

---

## 5) Trade-offs and Open Questions

- **Code size & SBCL compile-time budget (Candidate 1 & 3):** Monomorphization trades code space for speed ("Speed at the cost of space", Coalton Slide 3). Whole-image compilation on `host-app` currently produces `30.3 MB` of FASLs in `24.6 s` ([`refactor-summary.md`](refactor-summary.md#L24-L30)). We need a variant cap and body-weight budget that keep FASL growth and compile time within bounds.
- **Q1 (Host ABI scope):** Step 0 (§8.2) located `28` `bend-some-p`, `30` `bend-some-value`, `22` `make-bend-some`, and `31` `+none+` sites in `host-app/harness/`, plus `2,465` public `image` exports mentioning `Maybe`. Before choosing Option `2a-ii` over Option `2a-i`, inspect those ~30 sites (plus package-qualified wrapper/enum references) to confirm whether any host code relies on `(typep x 'bend-some)` or distinct struct identity for non-`Maybe` values.
- **Q2 (Container vs signature specialization — resolved by §8):** `regex`'s `TNode` (`183 MB`) and `markdown`'s `Ref`/`Lt` are monomorphic structs, so Option `2a-i` already reaches them; polymorphic `List<Maybe<T>>` callers (`List.replicate`, `List.set`) are handled by Candidate 1 or Option `2a-ii`.
- **Q3 (Polymorphic recursion & HOF closure capture — open; Candidate 1 is not built, §11):** Step 0 (§8.2) identified the concrete targets (`choose`, `Pair.fst`/`snd`, `List.replicate`, `List.set`, `Maybe.pure`, `Maybe.default`, `bind_pair`, `branch`, `wf.then`). Remaining open design detail for `mono.ts`: how to bound polymorphic recursion cycles and lift closures capturing linear `is Type` values safely.
- **Q4 (Sealing vs live reload — resolved in §10.1: on everywhere, `--debug` included, no flag):** Should `sb-ext:freeze-type` be default-on outside `--debug`, or opt-in via an explicit image/release flag so interactive SLY development (`demos/`) never hits frozen-struct redefinition errors?

---

## 6) Exploration & Rollout Plan

Follow the [`refactor-plan.md`](refactor-plan.md#L18-L29) discipline (**measure first, change one pass at a time, never relax semantics**):

1. **Step 0 — Static IR & Allocation Census: Done (see §8, [`tools/coalton-step0.ts`](../tools/coalton-step0.ts), [`tools/hub/fetch-hub-units.ts`](../tools/hub/fetch-hub-units.ts)).**
   Measured reachable post-pass Value IR across `host-app`'s 81-module image, `bench/{regex,text,hash,crypto}`, and 158 pure BendHub packages (`584` units), plus `host-app/harness/*.lisp`.
2. **Step 1 — Prototype one candidate per isolated worktree (`.worktrees/<name>`):**
   Build in the Step 0 priority order (§8.3): **Candidate 2a (`Maybe<T>`)** -> **Candidate 1 (`mono.ts`)** -> **Candidate 2c (`:enum`) & Candidate 4 (`freeze-type`)**; defer **Candidate 3** (ML/tensor workloads only), **Candidate 2b**, and **`<= 62b` packing**.
3. **Step 2 — Verification & Scoreboard Gate (per candidate, under `AGENTS.md` budgets):**
   - Check `uptime` first; run alternating timing rounds (`tools/image-bench/bench.sh`, 5 min budget) when measuring speed.
   - Correctness gate: `bun test/unit.ts` (45 s), `./test.sh` (10 min), `./variants.sh`, `bun harness/gen/run-all.ts` (2 min), `host-app` `./check.sh` (2 min), and `tools/hub/hub-sweep.py` (5 min).
   - Scoreboard gate: `tools/score/run.sh` + `bench/score/diff.ts` comparing bytes allocated, wall time, FASL bytes, compile time, and `speed 3` compiler notes.
   - Any candidate that fails to move allocation or time beyond the 7–12% measurement noise floor is recorded in [`ir-pass-backlog.md`](ir-pass-backlog.md) and not merged.

---

## 7) References

- Coalton language & compiler docs: https://coalton-lang.github.io/
- Robert Smith, *Toward safe, flexible, and efficient software in Common Lisp* (ELS): https://www.youtube.com/watch?v=of92m4XNgrM
- [`why-sbcl.md`](why-sbcl.md) — positioning of `bend-emit-cl` and why SBCL is the native backend
- [`techniques.md`](techniques.md) — current lowering, `products`, `sums`, `cursor`, `reuse`, `loops`, `tails`
- [`memory-ideas.md`](memory-ideas.md) — empirical allocation rule ("cost is bytes allocated") and `dynamic-extent` findings
- [`ir-records-rfc.md`](ir-records-rfc.md) — typed IR design and `W64` unboxing measurements
- [`pass-pipeline-rfc.md`](pass-pipeline-rfc.md) — Value/Machine pass layering and contracts
- [`ir-pass-backlog.md`](ir-pass-backlog.md) — `freeze-type`, `truly-the`, `W64` 62-bit ceiling, and `regex` `Some` census (`183 MB`)
- [`refactor-summary.md`](refactor-summary.md) — whole-image scoreboard baseline and SBCL 2.6.10 facts

---

## 8) Step 0 Census Results (Measured on `52282f1`)

Measured by running [`tools/coalton-step0.ts`](../tools/coalton-step0.ts) on the post-pass live Value IR (`PIPELINE` stages 0–8, with `pruneBase = true` on `host-app`'s `harness/gen/IMAGE.json`) and scanning all 85 hand-written `.lisp` files in `host-app/harness/` (excluding `harness/gen/`).

### 8.1 Summary Table Across `image`, Benchmarks, and BendHub

Measured across `image` (81 modules), the 6 benchmark cores, and all **158 pure BendHub packages** (`584` units fetched via [`tools/hub/fetch-hub-units.ts`](../tools/hub/fetch-hub-units.ts): **`549` ok**, `30` `bend_fail` rejected by Bend 2.0.40, `3` `emit_refused` (`bend-ml-tensor-gpu`, `bendtorch-gpu`, `bend-visgraph`), `2` `timeout` past 25 s (`bend-osdev-crypto`, `bend-osdev-gf`)). `bendhub-all` deduplicates across canonical `<hash>/<file>` source files (excluding `Base`); `bendhub-lib` additionally excludes `spec/` proof-specification files.

| Target | `reachDefs` | `liveDefs` | `preHof` → `liveHof` | `liveApply` | `polyDefs` | `polyCalls` (`conc`) | `Some` Make (`conc` / `any`) | `Maybe` Match (`conc` / `any`) | 1-fld Wrap Makes | Enum Matches (`>=3` ctors) | `<=62b` Pack Makes | Param ADT Makes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `image` (81 mods) | 17,721 | 19,051 | 62 → 43 | 39 | 77 | 342 (84) | 1,255 / 17 | 353 / 6 | 163 | 165 (51/69) | 105 | 17 (`turn/cover:Step`) |
| `regex` | 5,260 | 5,308 | 2 → 0 | 0 | 4 | 21 (13) | 80 / 3 | 92 / 1 | 0 | 2 (2/2) | 4 | 0 |
| `json` | 173 | 171 | 0 → 0 | 0 | 2 | 2 (2) | 1 / 0 | 1 / 0 | 0 | 0 (0/0) | 0 | 0 |
| `csv` | 84 | 90 | 0 → 0 | 0 | 0 | 0 (0) | 0 / 0 | 0 / 0 | 0 | 2 (1/1) | 0 | 3 (`Result`) |
| `markdown` | 11,071 | 11,137 | 65 → 5 | 2 | 4 | 21 (16) | 2,175 / 1 | 53 / 30 | 0 | 12 (5/5) | 2 | 0 |
| `hash` | 150 | 150 | 0 → 0 | 0 | 0 | 0 (0) | 0 / 0 | 0 / 0 | 0 | 0 (0/0) | 0 | 0 |
| `crypto` | 847 | 877 | 0 → 0 | 0 | 3 | 9 (8) | 13 / 0 | 11 / 0 | 0 | 0 (0/0) | 0 | 0 |
| `bendhub-all` (718 files) | 45,159 | 54,721 | 1,459 → 342 | 1,226 | 690 | 2,686 (877) | 4,686 / 76 | 1,171 / 181 | 155 | 396 (81/93) | 40 | 3,419 (2,178 pkg) |
| `bendhub-lib` (616 files) | 42,818 | 51,794 | 1,459 → 342 | 1,197 | 641 | 2,358 (691) | 4,603 / 55 | 1,126 / 152 | 155 | 396 (81/93) | 40 | 3,284 (2,178 pkg) |

*(Every `nested-maybe` count was **0** across `image` and the 6 benchmarks, and **3** across all 718 BendHub files — `0` in `Maybe` matches.)*

### 8.2 Key Findings & `host-app` vs the Wider BendHub Ecosystem

1. **Candidate 2a (`Maybe<T>` niche representation) is #1 across *both* `host-app` and BendHub (answers Q1 & Q2):**
   - **Concrete payloads dominate everywhere:** `image` has **1,255** concrete non-`Maybe` `Some` Makes (vs 17 `any`, 0 nested); `markdown` has **2,175** concrete `Some` Makes; `bendhub-lib` has **4,603** concrete `Some` Makes (vs 55 `any`, **3** nested) and **1,126** concrete `Maybe` Matches (vs 152 `any`, 0 nested), with **83** package constructors storing `Maybe` (`14` in `regex` including `TNode`, `67` in `image`).
   - **Host ABI surface (`host-app/harness/`, 85 files):** Hand-written Lisp directly references `bend-some-p` (28 hits), `bend-some-value` (30 hits), `make-bend-some` (22 hits), `+none+` (31 hits), and `bend-some` (85 regex hits including `bend-some-p`/`bend-some-value`/`make-bend-some`), with `0` hits for `bend-none-p` / `none-p`. Meanwhile, `image` has `2,465` public exports mentioning `Maybe`.
   - **Design implication:** Because `TNode` (`regex`) and `Ref`/`Lt` (`markdown`) store concrete `Maybe<...>` in `defstruct` slots, **unboxing `Maybe<T>` slots inside non-`Maybe` struct fields and internal defs (Option 2a-i)** — or **universal niche representation (Option 2a-ii)** once the ~25–30 host `bend-some` sites in `harness/` are verified — directly attacks the `183 MB` trie allocation in `regex` and the `4,603` `Some` sites across BendHub.

2. **Candidate 1 (`mono.ts`) matters much more on third-party BendHub libraries than on `host-app` alone (answers Q3):**
   - `sink` eliminates **76.6%** of BendHub's HOF calls (`1,459 → 342`), yet **`342` live HOF call sites** and **`1,197` live `Apply` (`funcall`) nodes** remain across `bendhub-lib` (vs only 43 / 39 in `image`).
   - `bendhub-lib` has **`641` polymorphic defs** and **`2,358` polymorphic calls (`691` passing concrete args: `487` scalar, `189` product, `17` string, `17` `maybe-concrete`)**:
     - `gralha-text-scan:scan.bend::choose` (188 concrete calls with scalar/string/other — `String` cursors cannot pass through `ANY` without specialization);
     - `Pair.fst` (88 concrete calls) and `Pair.snd` (63 concrete calls) — unboxing helpers returning `ANY` when unspecialized;
     - `List.replicate` (72), `Maybe.default` (36), `List.set` (27), `Maybe.pure` (25), plus HOF combinators `stelliferous:tensor_training.bend::bind_pair` (49 HOF), `gralha-text-scan:scan.bend::branch` (22), `bend-kit-http2:http2.bend::with_number` (19), `gralha-http-core:http.bend::when` (16), `stelliferous:with_metadata` (11+10), `emerging-eztoml:wf.then` (10).
   - Specializing `Maybe.pure`, `Maybe.default`, `List.replicate`, and `List.set` also feeds concrete types into Candidate 2a (`Maybe<T>`), eliminating `any` `Maybe` matches (`30` in `markdown`, `152` in `bendhub-lib`).

3. **Candidate 3 (Parameterized `defstruct` layouts) flips from empty in `host-app` to major in ML/tensor BendHub packages:**
   - In `host-app`'s `image`, only **1** type (`turn/cover:Step`, 17 Makes) qualified, and `0` in `regex`/`json`/`markdown`/`hash`/`crypto`.
   - Across **`bendhub-lib`**, **74 package types** (**2,178** package Makes; **3,284** total including `Base` `Result`/`Either`) have `any` slots at concrete instantiation sites — heavily concentrated in ML/tensor/proof packages such as `stelliferous` (`Tree` 888 Makes, `State` 239, `Tensor` 221, `Certificate` 82, `Walked` 67, `Division` 63, `Walking` 54, `States` 45, `Level` 38) and `bendtorch` (`PA` 38). Note that on 64-bit SBCL, `F32` / `U32` / `Nat` in `t` slots are already immediate tagged words (so `any` slots on scalars cost tag checks and prevent raw unboxed slot storage, whereas composite `Sigma`/struct payloads box).
   - **Implication:** Candidate 3 is unnecessary for `host-app`, `regex`, `json`, `markdown`, `hash`, and `crypto`, but becomes worth revisiting if targeting `stelliferous` / `bendtorch` numeric/tensor workloads.

4. **Candidates 2b & 2c (`:transparent` wrappers, `:enum`, `<= 62b` packing):**
   - **2b (1-field `Data` wrappers):** Still small ecosystem-wide — only **16** types (**155** live Makes) across 616 BendHub files (`bend-kit-int` `I32`/`I64`/`U8`/`U16`/`U64`: 99 Makes; `bend-ml-tensor` `Mat`/`Vec`: 28; `bendtorch` `DropP`: 5), and `0` in all 6 local benchmarks.
   - **2c (`:enum` & `<= 62b` packing):** Fieldless enums are widespread (**93** types, `81` with `>= 3` ctors, **1,975** Makes, **396** Matches in `bendhub-lib`, plus `69` types / `165` Matches in `image`: `Lex`, `Slot`, `Position`, `Cls`, `Shape`, `Mode`, `JKind`). By contrast, `<= 62b` multi-field `Data` records are rare across BendHub (**15** types, **40** live Makes total).
   - *Host ABI note (`host-app`):* Bare-symbol regex matching against `harness/*.lisp` hit `8/13` wrapper names and `46/69` enum names, but short unprefixed symbols like `state` (`511` hits) overlap ordinary Lisp identifiers; package-qualified checks are required before changing exported types.

### 8.3 Step 1 Priority

1. **First:** **Candidate 2a (`Maybe<T>` niche representation)** — largest measured win across both `host-app` (`1,255` `Some` Makes; `regex` `183 MB`; `markdown` `2,175` `Some` Makes) and the whole BendHub ecosystem (`4,603` concrete `Some` Makes vs `3` nested). Verify the ~30 host `bend-some` / `+none+` sites in `host-app/harness/` to choose between Option `2a-ii` and Option `2a-i` + typed slots.
2. **Second:** **Candidate 1 (`mono.ts`)**, targeting remaining HOF calls (`Apply`/`Lam`/`Ref`: 342 HOF / 1,197 `Apply` in BendHub) and polymorphic value helpers (`choose`, `Pair.fst`/`snd`, `List.replicate`, `List.set`, `Maybe.pure`, `Maybe.default`, `bind_pair`, `branch`, `wf.then`).
3. **Third (low-risk / broad polish):** **Candidate 2c (`:enum` for non-exported fieldless sums)** (396 matches in `bendhub-lib`, 165 in `image`) and **Candidate 4 (`sb-ext:freeze-type` outside `--debug` + `define-load-time-global`)**, measured strictly against FASL size, compile time, and `speed 3` compiler notes.
4. **Deferred / Workload-specific:** **Candidate 3 (parameterized `defstruct` layouts)** only for ML/tensor workloads (`stelliferous` / `bendtorch`, 0–17 Makes in `host-app` and text/regex/crypto benchmarks); **Candidate 2b (`:transparent`)** and **`<= 62b` packing** deferred unless a specific workload bottleneck appears.

---

## 9) Step 1 — Candidate 2a (`Maybe<T>` Universal Niche Representation) Results

### 9.1 Representation & Static Erasure (Option `2a-ii`)

Auditing all 85 hand-written Lisp files in `host-app/harness/` alongside [`test/conformance.ts`](../test/conformance.ts) and `--arena` (`arena-out` in [`src/runtime/runtime.ts`](../src/runtime/runtime.ts)) confirmed that every host caller interacts with `Base`'s `Maybe` exclusively through `+none+`, `make-bend-some`, `bend-some-p`, `bend-some-value`, and `(typep x 'bend-some)` / `(typep x 'maybe)`, and never passes `+none+` as a non-`Maybe` payload.

Option `2a-ii` (universal niche representation) was implemented in [`src/lower/heads.ts`](../src/lower/heads.ts), [`src/codegen/types.ts`](../src/codegen/types.ts), [`src/codegen/print.ts`](../src/codegen/print.ts), [`src/codegen/form.ts`](../src/codegen/form.ts), [`src/lower/to-machine.ts`](../src/lower/to-machine.ts), and [`src/pass/loops.ts`](../src/pass/loops.ts):

- **Exact bijection across arbitrary nesting and `any`:** Lisp values partition into `none` (`defstruct` singleton `+none+`), internal `$some-box` (`defstruct` wrapping `none` or nested `$some-box`), and all other Lisp values. `make-bend-some` wraps `v` in `$some-box` iff `(or (none-p v) ($some-box-p v))` and returns `v` directly otherwise; `bend-some-p` is `(not (none-p x))`; `bend-some-value` unboxes `$some-box` or returns `x`; `(deftype bend-some () '(not none))` keeps `(typep x 'bend-some)` exact while `(deftype maybe () '(or none bend-some))` simplifies to `T` in SBCL (eliminating 2-struct entry checks on `maybe` parameters at `safety 1`).
- **Zero-cost static fast path (`directMaybeElem`):** Whenever static IR type `T` cannot inhabit `none` or `$some-box` (any known scalar, `String`, `List`, `Array`, `Sigma`, `fn`, or inhabited non-`Maybe` `adt`), `Make("Some", [x])` emits `x` directly (`0` bytes allocated, no helper call) and `Field("Some", 0, m)` emits `(the <readTy> m)` or `m` directly. Polymorphic (`any`) and nested `Maybe<Maybe<...>>` sites fall back to inline `make-bend-some` / `bend-some-value`.

### 9.2 Scoreboard & Verification Gates

**Whole-image compiler & static scoreboard (`host-app`, 81 modules + runtime + Base vs `52282f1`):**

| Metric | Baseline (`52282f1`) | Candidate 2a (`niche`) | Delta |
|---|---:|---:|---:|
| Emitted Lisp code bytes (81 modules + runtime + Base) | `6,754,503` | `6,710,708` | **`-43,795 B` (`-43.8 KB`)** |
| Emitted Lisp code bytes (`--whole` `regex`) | `1,921,532` | `1,917,869` | **`-3,663 B` (`-3.7 KB`)** |
| FASL bytes (`file` policy, `bench/score/notes.sh`) | `30,441,750` | `30,082,567` | **`-359,183 B` (`-359.2 KB`, `-1.18%`)** |
| FASL bytes (`speed3` policy, `bench/score/notes.sh`) | `30,428,462` | `30,069,271` | **`-359,191 B` (`-359.2 KB`, `-1.18%`)** |
| FASL bytes (`--whole` `regex`) | `4,996,309` | `4,915,736` | **`-80,573 B` (`-80.6 KB`, `-1.61%`)** |
| SBCL compile time (`file` / `speed3`) | `25.46 s` / `25.51 s` | `24.94 s` / `24.85 s` | **`-0.52 s` / `-0.66 s`** |
| SBCL compiler notes (`speed 3`) / warnings | `384` / `0` | `384` / `0` | **`0` / `0`** |
| `defs-keep.tsv` (`bench/score/defs.ts --check`) | PASS | PASS | **0 regressions** |

**`image-bench` 2x alternating runtime & allocation (`5` runs/workload x `2` alternating rounds, Apple M3 Max idle, best ms across rounds, all answers identical across all 6 lanes):**

| Workload | `base` (`file`) ms | `niche` (`file`) ms | `file` ratio | `whole-base` ms | `whole-niche` ms | `whole` ratio | `base` MB | `niche` MB | MB delta |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `regex 20000 short cases` | `280.82` | `259.93` | **`0.93x` (`-7.4%`)** | `286.55` | `269.66` | **`0.94x` (`-5.9%`)** | `1253.348` | `1070.659` | **`-182.689 MB` (`-14.6%`)** |
| `regex 5000 medium cases` | `140.56` | `131.40` | **`0.93x` (`-6.5%`)** | `140.65` | `132.41` | **`0.94x` (`-5.9%`)** | `668.235` | `571.678` | **`-96.557 MB` (`-14.4%`)** |
| `regex find \p{Lu}{4}\d{4} @text` | `7.24` | `6.73` | **`0.93x` (`-7.0%`)** | `7.03` | `7.20` | `1.02x` | `13.917` | `11.768` | **`-2.149 MB` (`-15.4%`)** |
| `regex find (?i)\w+@\w+\.zz @text` | `9.41` | `9.02` | **`0.96x` (`-4.1%`)** | `9.65` | `9.68` | `1.00x` | `8.598` | `7.337` | **`-1.261 MB` (`-14.7%`)** |
| `regex find [A-Z]{3}\d{5}[a-z]{4} @text` | `5.30` | `5.28` | `1.00x` | `5.31` | `5.51` | `1.04x` | `2.358` | `2.097` | **`-0.261 MB` (`-11.1%`)** |
| `regex is_match [A-Z]{3}\d{5}[a-z]{4} @text` | `11.76` | `10.91` | **`0.93x` (`-7.2%`)** | `11.30` | `10.89` | **`0.96x` (`-3.6%`)** | `0.000` | `0.000` | `0.000 MB` |
| `regex find zqxjv_nomatch @text` (compile) | `3.99` | `4.31` | `1.08x` | `4.27` | `4.13` | `0.97x` | `0.026` | `0.013` | **`-0.013 MB` (`-50.0%`)** |
| `toml parse 300 models, 99367 chars` | `8.10` | `8.11` | `1.00x` | `-` | `-` | `-` | `43.666` | `43.666` | `0.000 MB` |
| `hash xxh64 4194301 bytes` | `11.23` | `11.36` | `1.01x` | `-` | `-` | `-` | `8.389` | `8.389` | `0.000 MB` |
| `wire chat stream, 9212 events` | `0.54` | `0.55` | `1.02x` | `-` | `-` | `-` | `0.878` | `0.878` | `0.000 MB` |

*(Candidate 2a eliminated **`182.69 MB`** of the predicted `183 MB` `bend-some` allocation on `regex 20000 short cases` and **`96.56 MB`** on `regex 5000 medium cases`, cutting wall time by **6.5%–7.4%** on `file` and **5.9%** on `--whole`, while reducing whole-image FASL size by **359.2 KB** with zero new compiler notes.)*

**Correctness gates passed:**
- `./test.sh`: `970` functions (`849` compared, `12,534` equal, `0` differ, `0 s` waited) + new unit test verifying `0` bytes allocated over `100,000` `Maybe<U32>` iterations, depth-2/depth-3 nested `Maybe`, polymorphic `Maybe.pure` / `Maybe.default`, `frame-loop`, and host `typep` / `bend-some-p` / `bend-some-value`.
- `host-app` host cores against Bend: **`74 / 74` cores equal (`0` differ)**.
- BendHub compile sweep (`tools/hub/hub-sweep.py`): **`550 SBCL_CLEAN`**, `1` pre-existing `SBCL_STYLE_WARN` (`bend-ml-bpe-tokenizer`), **`0 SBCL_WARN`**, **`0 SBCL_ERROR`**, **`0 EMIT_CL_FAIL`** across `194,406` defuns.

---

## 10) Step 1 — Candidates 2c (Fieldless Sums as Fixnums) and 4 (Sealing, Load-Time Globals) Results

### 10.1 What Is Emitted

- **Candidate 2c.** An ADT whose constructors all have no live field, and which is not a builtin with a representation of its own, is the fixnums `0 .. K-1` in declaration order (`isEnumAdt`, `enumCtorTag` in [`src/lower/heads.ts`](../src/lower/heads.ts)). A `Make` prints the number and a `Match` arm tests `(eql x <k>)`. The names the host uses stay: `(deftype <ctor> () '(eql <k>))`, `+<ctor>+`, `make-<ctor>`, `<ctor>-p`, and `(deftype <adt> () '(integer 0 <K-1>))`. A struct slot of such a type is declared `:type <adt>` with the default `0`. This is every fieldless ADT, exported or not: §8.3 named the non-exported ones only.
- **Candidate 4.** `#+sbcl (declaim (sb-ext:freeze-type ...))` follows every emitted `defstruct` and the runtime's own structs (`tuple lt eq-cmp gt wnil wcon bthunk bstr-slice bstr-cat`). A nullary singleton `+<ctor>+`, and the runtime's `+lt+ +eq+ +gt+ +wnil+ +ascii-strings+`, are `sb-ext:define-load-time-global` with a declared type, where they were `defparameter`.
- **`--debug` (Q4).** The freeze lines are emitted under `--debug` too. `test/debug.test.ts` holds that `--debug` changes the policy lines and nothing else, and a debug module already refuses a plain runtime, so the two are never mixed. The cost: a struct an image has frozen cannot be given a subtype or another layout in that image, debug or not.
- **A consequence for hand-written Lisp.** A value of a fieldless ADT is no longer of a type of its own: `0` is the first constructor of every such ADT. `(typep x '<ctor>)` and `<ctor>-p` answer for the number, not for the ADT, so a dispatch over values of two different fieldless ADTs, or over one and an integer, cannot tell them apart.

### 10.2 Scoreboard (`host-app` image, 81 modules + runtime + Base, vs Candidate 2a at `39d769a`)

`tools/image-bench/bench.sh` of host-app, the two generated directories in turn, twice each, 5 runs a workload; load average 7.0 falling to 2.9 over the four runs.

| Metric | Candidate 2a | Candidates 2c + 4 | Delta |
|---|---:|---:|---:|
| FASL bytes (`file`) | `30,072,607` | `28,159,730` | **`-1,912,877 B` (`-6.36%`)** |
| FASL bytes (`speed3`) | `30,059,311` | `28,143,711` | **`-1,915,600 B` (`-6.37%`)** |
| Build seconds (`file`), the two rounds | `25.9`, `26.0` | `24.2`, `24.8` | faster in both rounds |
| Build seconds (`speed3`), the two rounds | `26.6`, `27.2` | `24.0`, `26.1` | faster in both rounds |
| Fieldless ADTs lowered to fixnums | `0` | `71` | |

Workloads, best of the two rounds, `file` policy:

| Workload | 2a ms | 2c + 4 ms | x | MB allocated (both) |
|---|---:|---:|---:|---:|
| `regex 20000 short cases` | `264.06` | `255.46` | `0.97x` | `1070.659` |
| `regex 5000 medium cases` | `136.04` | `128.32` | `0.94x` | `571.678` |
| `toml parse 300 models, 99367 chars` | `8.50` | `6.61` | `0.78x` | `43.666` |
| `hash xxh64 4194301 bytes` | `11.21` | `11.27` | `1.01x` | `8.389` |
| `wire chat stream, 9212 events` | `0.56` | `0.50` | `0.89x` | `0.878` |

- All 31 workloads give the same result in every lane and round, and none allocates a different number of bytes.
- Over the 26 workloads of 1 ms or more the geometric mean is `0.984x` (`file`) and `0.985x` (`speed3`). The single-pattern regex rows move between `0.94x` and `1.07x` at 4–5 ms each, which two rounds on a machine that was not idle do not resolve; `toml` is the one row outside that band.
- Not measured here: the `--whole` regex lane, and each candidate alone. An earlier `bench/score/notes.sh` run on the same emitted files gave Candidate 4 alone `28,707,945` FASL bytes and `384` `speed 3` notes, and 2c + 4 `383` notes and `0` warnings; it also gave 2c + 4 a build of `27.3 s` against `25.0 s`, which the four builds above do not show.

### 10.3 Checks Passed

- Unit tests: `568` pass, `0` fail, with a new test of the fixnum representation, the typed slot, the host's `etypecase`/`-p`/`+ctor+` names, and the freeze line with and without `--debug`.
- `./test.sh`: `970` functions, `849` compared, `12,534` cases equal, `0` differ, `0 s` waited.
- host-app's cores against Bend: `74` of `74` equal.
- BendHub compile sweep: `584` units of `157` packages: `559 SBCL_CLEAN`, `1 SBCL_STYLE_WARN` (`bend-ml-bpe-tokenizer`, the same on `52282f1`), `0 SBCL_WARN`, `0 SBCL_ERROR`, `0 EMIT_CL_FAIL`; `21 UPSTREAM_BEND_FAIL` and `3 EMIT_CL_REFUSED` are not the emitter's output.
- Not run: host-app's harness (`./check.sh`) on this emitter. Its hand-written Lisp is where the consequence in §10.1 would show, and that is checked when the pin moves.

---

## 11) Candidate 1 (`mono.ts`) — Not Built, Recorded in the Backlog

Decided after the census was run again on `1cd4930` (`bun tools/coalton-step0.ts`), before any code: no timed workload can show the pass's gain, so by the gate of §6 it would not be merged. The entry is in [`ir-pass-backlog.md`](ir-pass-backlog.md), "Monomorphization and specialization on a function argument (measured, not done)".

- **The function-argument half:** the first targets in `image` are `toolscript/sched:seq` (14 calls) and the toml package's `wf.then` (10). Both are emitted as `:inline` defs whose body is one `funcall` of the parameter, and a call that passes a `lambda` written there is SBCL's to open. That SBCL opens them was read from the emitted Lisp and is not confirmed by a disassembly. The other calls pass a variable, which no specialization reaches.
- **The type half:** `List.replicate` (14 calls in `image`, 8 in `regex`) builds tables once. `Maybe.default` and `Maybe.pure` no longer make a `Some` after §9; what their calls still cost was not read. What is left in `image` is about 13 calls of `Int.ext`, `Int.shl`, `Int.shr` and `Word.or` with `W64` arguments.
- **The benchmarks:** `regex`, `json`, `csv`, `hash` and `crypto` have `0` live calls that pass a function; `markdown` has `5`.
- **Where the targets are:** BendHub packages (§8.2 item 2: `choose` 188 calls, `Pair.fst`/`Pair.snd` 151, `bind_pair` 49), none of which has a workload that runs. A workload over one of them is the first step of taking this up again.

Q3 stays open with it.
