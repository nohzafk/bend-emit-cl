# Optimization Techniques & Data Representations

This document describes how `bend-emit-cl` maps Bend 2 types onto SBCL, how each IR optimization pass works (and what `--report` reports), how SBCL compilation is hardened, and which candidate optimizations were measured and intentionally left out.

For the IR design, pass ordering, and whole-image architecture, see [IR Design, Pass Pipeline & Whole-Image Architecture](ir-and-pipeline.md). For memory model and arenas, see [Memory Model & Arenas](memory.md).

---

## 1. Data Representations & Host Boundary

| Bend Type | Internal Lisp Type / Form | Runtime Semantics & Boundary Guarantees |
|---|---|---|
| `Nat` | `(unsigned-byte 48)` (`bend-nat`) | Unboxed 48-bit fixnum capped at `2^48 - 1` (`281,474,976,710,655`). `nat-chk` signals `"bend: a Nat past the largest immediate 2^48-1"` instead of silent wrap or bignum allocation. Host inputs validate `0 .. 2^53` via `nat-in`. |
| `U32` | `(unsigned-byte 32)` (`bend-u32`) | Modulo `2^32` via `(logand #xffffffff ...)`, compiling to unboxed SBCL modular arithmetic. Total operations match Bend: div-by-0 returns `0`, mod-by-0 returns dividend, shift `>= 32` returns `0`. |
| `F32` | unboxed `single-float` | Immediate tagged 32-bit float on 64-bit SBCL (0 bytes allocated even inside lists/structs). Host inputs coerce via `f32-round`. Operations follow IEEE-754 with traps masked (see [F32 Traps](#f32-traps-ieee-floats)). |
| `Char` | `bend-u32` (Unicode code point) | `bchar` clamps surrogates (`#xd800..#xdfff`) and code points `> #x10FFFF` to `#xfffd` (`U+FFFD`) because Lisp `character` requires a Unicode scalar. *(Documented divergence from Bend, which keeps arbitrary `U32` codes in `Char`.)* |
| `Bool` | `boolean` (`nil` / `t`) | Compiles directly to Lisp truthiness (`False` -> `nil`, `True` -> `t`); `Bool.and`/`Bool.or` compile to `(and ...)`/`(or ...)`; `Bool.pick` lowers to `if`. |
| `List<T>` | `list` (`cons` / `nil`) | Native proper Lisp lists with zero wrapper overhead. |
| `String` | `bend-string-val` | Flat `(simple-array character (*))`, `bstr-slice` O(1) cursor, or `bstr-cat` binary rope; flattened via `bstr->string` at public return boundaries. |
| `Sigma<A, B>` | `tuple` struct | Frozen immutable `defstruct` (`make-tuple`, `tuple-fst`, `tuple-snd`); unboxed internally to `cl:values` by the product pass. |
| `Cmp` | `bend-cmp` | Frozen empty structs with `sb-ext:define-load-time-global` singletons `+lt+`, `+eq+`, `+gt+`. |
| `Word` | `bend-word` (`wnil` / `wcon`) | Frozen immutable structs for balanced bit-word literals (`+wnil+` load-time global). |
| `Array<U32>`, `Array<Char>` | `(or simple-vector (simple-array (unsigned-byte 32) (*)))` | `bend-u32` elements. A monomorphic `Array.new`/`ALeaf` allocates the unboxed `(simple-array (unsigned-byte 32) (*))`; an array a polymorphic constructor made is a `simple-vector`, and every typed operation dispatches over both. |
| `Array<F32>` | `(or simple-vector (simple-array single-float (*)))` | Unboxed `single-float` elements. Monomorphic allocations produce `(simple-array single-float (*))`, and the typed operations dispatch over both representations. |
| `Array<A>` (polymorphic `A`) | `(or simple-vector (simple-array (unsigned-byte 32) (*)) (simple-array single-float (*)))` | Power-of-two mutable vectors with index masking (`& (len-1)`); the polymorphic `array-*` runtime functions `etypecase` over the three representations. `Array.new` signals `bend: Array.new of depth D ...` before allocating when `2^D` reaches `array-total-size-limit` or exceeds `(sb-ext:dynamic-space-size)`. *(Divergence: Bend shares subtrees.)* |
| `Array<T>` (any other `T`) | `simple-vector` | Power-of-two mutable vectors with index masking (`& (len-1)`). |
| `Maybe<T>` (`Base`) | `none` + niche `Some` | `None` is a frozen empty `defstruct` singleton `+none+`. Where `T` cannot inhabit `none` or `$some-box` (`directMaybeElem`), `Some{x}` lowers directly to `x` (**0 bytes allocated**) and field reads lower to `(the <readTy> m)` or `m`. Nested `Maybe` and `any` wrap `none`/`$some-box` in an internal frozen `$some-box`; `(deftype bend-some () '(not none))` and inline `make-bend-some`/`bend-some-p`/`bend-some-value` keep host calls and `typep` exact. |
| Fieldless ADTs | `(integer 0 (K-1))` | Pure fieldless sums (`isEnumAdt`) lower to fixnums `0 .. K-1` in declaration order: `Make` prints the literal integer, `Match` tests `(eql x <k>)`, struct slots carry `:type <adt>` with default `0`. `(deftype <ctor> () '(eql <k>))`, `+<ctor>+`, `make-<ctor>`, and `<ctor>-p` stay exported for host callers. *(Note: `0` is shared across distinct fieldless ADTs, so runtime `typep` cannot distinguish two different fieldless ADTs from each other or from fixnums.)* |
| Other ADTs | frozen `defstruct` + `deftype` | Constructors with fields emit `defstruct` followed by `#+sbcl (declaim (sb-ext:freeze-type <sym>))` (including under `--debug`). Slots are `:read-only t` unless reused by cell reuse. Nullary constructors of mixed sums emit a frozen empty `defstruct` and typed `define-load-time-global +<sym>+`. Multi-constructor sums emit `(deftype <name> () '(or ...))`. |

### Host boundary conversions (`host_in` / `host_out`)

Public wrappers normalize values once on entry and exit so internal functions stay on native representations:
- **`host_in`**: validates `Nat` (`0 .. 2^53` via `nat-in`), rounds `F32` (`f32-round`), and normalizes `String` (`str-in`).
- **`host_out`**: flattens returned `String` values via `bstr->string` into `(simple-array character (*))`. Strings nested inside returned records or lists may still be slices or ropes and should be read with `bstr->string`.

### F32 traps (`ieee-floats`)

SBCL defaults to signalling on `:overflow`, `:invalid`, and `:divide-by-zero`, whereas Bend returns IEEE-754 `NaN` and `±inf`.

- `f32Work` ([`src/codegen/f32-entry.ts`](../src/codegen/f32-entry.ts)) computes a least fixpoint over the call graph (including across modules and into Base in `--image` mode) of every def that reaches an F32 primitive or accepts an `F32` host argument.
- Public wrappers for those defs execute under `ieee-floats` (`sb-int:with-float-traps-masked` for those three traps): one mode switch per public call, zero per operation. Other public entries do not touch float modes.
- `f32-sqrt`, `f32-log`/`log2`/`log10`, `f32-asin`/`acos`, `f32-pow`, and `f32-mod` return `NaN` where CL would return a complex number or signal; `f32-mod` matches C `fmod` (`-0` preserved, `x mod inf = x`); `log2`/`log10` compute in double precision like C.
- `f32-div` passes the divisor through its word (`get-lisp-obj-address`/`%make-lisp-obj`) so SBCL neither constant-folds `0.0/0.0` to `1.0` nor emits compile-time division-by-zero style warnings.
- Under `#+sbcl`, `f32-eq`..`f32-ge` and `F32.to_u32` guard operands with `sb-ext:float-nan-p` (keeping closures called outside `ieee-floats` safe), and `f32-show` searches shortest `0..8`-digit round-trips matching Bend formatting.

### Runtime string representation (`bend-str`)

1. **Flat `(simple-array character (*))`**: canonical form at host boundaries and for small strings.
2. **`bstr-slice` (`base`, `start`, `len`)**: O(1) substring and tail cursor.
3. **`+ascii-strings+`**: pre-allocated 128-entry cache of 1-character strings for ASCII `0..127`.
4. **`bstr-store` copy-on-escape**: a slice stored into a constructor field or list is copied into a right-sized array if it covers less than 1/4 of its backing array (bounding retention to <= 4x length); longer slices are kept as-is so parsers storing the remaining input do not copy per step.
5. **`bstr-cat` binary ropes (`+bstr-link-min+ = 64`)**: concatenations below 64 chars copy immediately; larger ones allocate a rope node. `bstr-flatten` materializes ropes iteratively from back to front without recursion, pushing only when both sides are unflattened, and publishes the flattened cache via `sb-ext:compare-and-swap` for thread safety (always on the heap, never inside an arena).
6. **Rope head & put-back**: `bstr-head` reads the leftmost leaf without flattening; `bstr-con` prepending a character that already sits immediately before a slice extends the slice back by 1 in O(1) without allocating a rope.

### Specialized arrays (`Array<U32>`, `Array<Char>`, `Array<F32>`)

An `Array` is typed as the union of the representations it can have, and an array whose element type is known at the allocation is unboxed:

1. **Allocation**: `array-new-as` and `array-leaf-as` build `(simple-array <type> (*))` with `:element-type '<type>`; `array-new` and `ALeaf` under a type variable build a `simple-vector`. `array-new-check` bounds the depth before anything is allocated, so both paths signal the same `bend: Array.new of depth D ... (~D bytes of dynamic space)` error.
2. **Typed operations**: `array-set-as`, `array-ref-as`, `array-get-as`, `array-get-values-as`, `array-get-unchecked-as`, `array-get-unchecked-values-as`, `array-swap-as` and `array-swap-values-as` expand to an `etypecase` over `simple-vector` and `(simple-array <type> (*))`, declare the element they read `(the <type> ...)`, and bind only gensym'd locals so an expansion cannot shadow a caller's variable. The pair-returning form (`make-tuple`) and its two-value twin (`values`) of `PAIR_VALUES` both write the union element type.
3. **Polymorphic operations**: `array-get`, `array-set`, `array-swap`, `array-get-unchecked`, `array-node` (`ANode` concatenation), `array-ref` and their `-values` twins dispatch over all three representations with one `etypecase`; `ANode` splitting (`subseq`), `ALeaf` reads and `Array.clone` (`copy-seq`) work on each of them.
4. **Host ABI**: a CL host passes a `simple-vector` where `Array<U32>`/`Array<Char>`/`Array<F32>` is expected and the elements are read and written in place, the same object coming back (`eq`); a returned array is read with `aref` and tested with `vectorp`/`typep`, never `svref`/`simple-vector-p`. A `simple-array` of the other specialized element type signals a `TYPE-ERROR`.
5. **Arenas**: `arena-out` copies an unboxed array with `copy-seq`, keeping its element type and its place in the `seen` table, so an array reached twice in one result comes back as one object.

---

## 2. Value-Phase Passes

### Record Rebuild Elimination (`src/pass/rebuild.ts`, `--report rebuild`)

Bend code frequently destructures a record and reconstructs an identical copy (e.g., `Bytes{l, buf}` in Base's `Bytes.concat.total`).

- **Rule**: a `Make` of constructor `X` whose arguments are variables naming fields `0..n-1` of the same matched variable `v` (in order, inside `X`'s arm of a `Match` on `v`) is replaced directly by `v`. Arguments are rewritten bottom-up, so nested rebuilds (`Cursor{Bytes{len, buf}, pos, start, end}`) collapse to the outer variable.
- **Safety for non-`Data` (`is Type`) records**: because a non-`Data` record may later be overwritten in place by cell reuse, `v` may stand for at most one `Make` on any path (different `Match` arms are separate paths) and for none inside a `lambda`. `Data` records are immutable and have no path limit.
- **Cascade**: unread pattern fields are dropped before machine lowering, single-constructor matches whose arm reads no fields collapse to their arm, and heap-frame holes push `v` (1 slot) instead of its fields.

### Trees of Comparisons as Tables (`src/pass/tables.ts`, `BEND_EMIT_TABLES=0`)

Generated lookup tables (BendHub's Unicode tables, bend-kit's case folding) are written as binary-search trees of defs: a node `gc.n7(lt: Bool, +c: U32)` matches on the comparison its caller made, and each arm is a leaf or the call `gc.n3(U32.is_lt(c, K), c)`. Emitted as written, each node is a compiled function, and every one of them stays in a saved core.

- **Rule**: a def whose body is the call of such a node with `U32.is_lt(p, K)`, `p` one of its U32 parameters, and its parameters in order is a root. The tree under it is walked into a sorted list of intervals of `p`, one leaf each, equal neighbours merged, equal leaves numbered once. The root becomes a binary search in a vector of the intervals' starts, which reads the leaf's number from a second vector.
- **Leaves**: a closed leaf the printer writes as a number, a string, `nil`, `t` or conses of those is read from a third vector (a list there is one list every call returns: no pass writes into a cell it did not make). A leaf that reads the parameters is evaluated as the tree evaluated it, found by halving the leaves' numbers.
- **Limits**: a call in an arm to a node of the tree's arity that compares another parameter (a tree on another key, as `comp` goes from `b` to `a`) is a leaf; any other call of such a node, with the parameters changed or out of order, leaves the tree as it is. A tree of fewer than 8 intervals stays as it is. A node no def left calls and that has no public entry is not emitted, so the pass shrinks a module only where its nodes have no entries (an `importOnly` module).
- **Measured effect** (the host image, SBCL 2.6.11): Unicode `gc` (4,143 nodes) and regex folding `others` (585 nodes) become 2 searches; the saved core went from 78.1 MB to 73.5 MB.

### Mutual Tail-Loop Merging (`src/pass/merge.ts`, `--report loop`)

Tarjan SCC analysis (`loop_of`) groups mutually tail-recursive functions into multi-arm loops. When one definition in an SCC can run the loop alone (each jump to another member inlines that member's body, substituting variable arguments directly and non-variable arguments at their single read without duplicating or reordering evaluation), `mergeLoop` folds the SCC into a single-def loop (e.g., Base's `String.starts_with.go` and `.if`). The other definitions remain as thin entries calling the merged loop. This unlocks single-def passes (`pairs`, `peel`, `sums`, `build`).

### Helper Sinking (`src/pass/sink.ts`, `--report sink`, `BEND_EMIT_SINK=0`)

Bend expresses conditionals via `match`, so idioms like `find.pick(String.eq(n, m), h, find(n, t))` pass an expensive or recursive computation to a tiny helper that only reads it on one arm.

- Using value-phase demand analysis (`unreadOnSomePath` in [`src/pass/strict.ts`](../src/pass/strict.ts)), `sinkCalls` inlines a non-loop, non-recursive helper of IR weight `<= 24` when a call passes a computed argument to a parameter not read on every path:
  - variable arguments substitute by name; constants copy to each read;
  - arguments read on every path are bound ahead of the body in argument order (allowing a self-call like `join(walk(right), walk(left))` to become a heap frame later);
  - arguments read on some paths are placed at their single read (declined if read twice on a path or inside a lambda).
- If a sunk helper immediately calls a literal lambda argument (`List.any.if(u => ..., f(h))`), `applied` beta-reduces it with zero closure allocation.
- Up to 16 helper expansions per definition. On a host application's 81-module image, `sink` applies to 271 defs, turning 44 into tail loops.

### Product Unboxing (`src/pass/products.ts`, `--report pairs`)

Splits `Sigma` pairs and single-constructor `is Data` records (including nested products and pass-through calls) into flat parameters and SBCL multiple values (`cl:values`).

- **Analysis**: computes how deeply each return value is constructed from product parts (growing bottom-up from constructors and pair primitives) and how deeply each parameter is consumed only in parts (shrinking top-down whenever a value is used whole).
- **Twins** ([`src/pass/sig.ts`](../src/pass/sig.ts), [`src/pass/twin.ts`](../src/pass/twin.ts), [`src/pass/normal.ts`](../src/pass/normal.ts)): creates specialized twins on demand (capped at 8 twins per def, `VARIANTS`) taking unboxed fields (`$sN`) and/or returning multiple values (`$mv`), while keeping the original boxed entry for callers that need it. Non-`Data` records are excluded (they belong to cell reuse).
- **Measured effect**: on `bend-kit-hash` (16.7 MB input), `fnv1a64` dropped from 232 ms / 2,147 MB to 65.3 ms / 0 MB, and `siphash13` dropped from 164 ms / 906 MB to 15.9 ms / 0 MB.

### Cross-Call String Cursors (`src/pass/cursor.ts`, `--report peel`)

Eliminates per-character `bstr-slice` allocation in string walkers and helper readers by passing `(base: bstr, idx: fixnum, end: fixnum)` directly in registers.

- Runs after `products` and specializes both ordinary defs and product twins (excluding multi-def loops; cap 8 cursor twins per def, `CUR_TWINS`).
- **Walkers** (self-loops stepping a string by tail) unpack `(bstr-span s)` once at entry and advance `idx` with `1+`, reconstructing a slice only at escape sites.
- **Readers** (callees that test/read/pass the string in supported ways) receive `(base, idx, end)` twins (`$curN`); a reader whose result is always a suffix of one cursor parameter (or `""`) returns the end index as a fixnum (`$sufN`) instead of a slice.

### Sum-State Splitting (`src/pass/sums.ts`, `--report sums`, `BEND_EMIT_SUMS=0`)

Pure Bend state machines often carry a sum-typed state across loop rounds, allocating a new constructor record every iteration only to match on it at the top of the next round.

- Gives the loop a twin taking `(tag, slot_0, ..., slot_k)` as separate parameters, where `tag` is the constructor's integer index and fields share slots by kind (`Nat`, `U32`, `Char` each have dedicated typed slots; other fields share slots typed with their common type if every constructor fills them, or `t` otherwise; unused slots carry `0`).
- Helper defs returning the next state get `$mv`-style twins returning `(values tag slots...)`.
- **Limits**: at most 6 field slots besides `tag`, 4 twins per def, 12 restart attempts. Only splits a parameter that at least one round constructs anew (walk-only loops are untouched), and never splits a sum that escapes whole, enters another constructor, or is captured by a closure. `Maybe` and `List` are excluded.
- **Measured effect** (SBCL 2.6.10, M3 Max): JSON `parse.bytes` dropped from 7.95 ms / 35.4 MB to 7.29 ms / 16.8 MB (matching a hand-written loop's 16.7 MB); JSON `encode.bytes` allocation dropped 6.3 -> 4.1 MB; CSV `parse` 21.6 -> 20.3 MB; 17 loops split in the host image (+0.68% FASL).

### Bounded Stack Recursion (`src/pass/bounded.ts`, `--report frames`, `BEND_EMIT_BOUNDED=0`)

A non-tail self-recursive def that matches on a `Nat` fuel parameter and passes the predecessor to every self-call can safely run on the machine stack when a caller supplies a literal fuel `<= 256` (`DEPTH`).

- Emits a stack-recursive twin `<def>$st` allocating zero heap frames, while the original def remains a heap-frame loop for computed/large fuels and external callers.
- **Safety guard**: generated only when the body is `<= 200` nodes and no reachable def applies a closure, calls the def again, or calls another `$st` twin — guaranteeing bounded stack nesting (worst-case body measured at 1.5 KB/level, 2.9 KB under `--debug`).
- **Measured effect**: regex 20,000 short cases dropped from 286 ms / 1,446 MB to 274 ms / 1,253 MB; 5,000 medium cases from 150 ms to 138 ms (+0.03% FASL on the host image).

### IR-Weighted & Per-Round Inlining (`src/pass/inline.ts`)

Decides SBCL inline proclamations from post-specialization value-phase IR weights (operations/constructors/fields/lambdas = 1, calls = 2, non-trivial match arms = 1, vars/literals/lets = 0) rather than Lisp text length:

- **Global `:inline`**: body weight `<= 24` and expanded weight `<= 96` (`LIMITS`), excluding loops and forward/self references. In modules with `> 3000` reachable defs (`HUGE_UNIT_DEFS`, counted per module in `--image`), single-use helpers are held back unless expansion makes them eligible.
- **Per-round `:kept` inlining**: defs too large for global inlining (`<= 120` expanded weight, `LIMITS.round`) are proclaimed inline before definition and `notinline` immediately after (`:inline :kept`), then locally declared `(declare (inline ...))` inside loops whose every jumping path calls them (or every jumping arm of a `>= 3`-state machine loop, `LIMITS.states`). Total loop expanded weight is capped at `1800` (preventing SBCL compile-time heap explosions such as AES's 16x S-box unrolling).
  - **Measured effect**: on `bend-kit-hash` (16 MB), SipHash-1-3 dropped from 21.9 ms to 9.8 ms and CRC-32 from 11.6 ms to 10.4 ms; on JSON `parse.bytes`, per-state-arm `:kept` inlining dropped 7.3 ms to 6.5 ms.
- **Large-body compile policy**: non-loop defs with unexpanded weight `> 480` or expanded weight `> 1800` emit local `notinline` declarations and a cheaper compile policy to avoid SBCL compile-time cliffs.

---

## 3. Machine-Phase Passes & Codegen

### Arity Hoisting & Dense `U32` Lookup Tables

- **Arity hoisting (`fun_of`, `def_raise`)**: flattens leading `Lam`/`Mat` wrappers up to the checked telescope arity into multi-argument `defbend` functions instead of curried closures.
- **Spare literal row pruning (`lits_spare`)**: strips redundant bit-masked default rows generated by Bend's bit-wise word matching so SBCL compiles dense chains of `(= w k)` into jump tables.
- **Dense `U32` lookup tables (`lits_table`)**: non-loop `U32` matches with `>= 8` full-width constant rows (`LITS_TABLE_MIN`, density >= 50% when missing keys share a constant default) lower to a content-hashed `sb-ext:defglobal` specialized array (`(simple-array (unsigned-byte 8|16|32) (n))`) indexed by `aref`. Turning a giant `cond` into one `aref` makes the def small enough to inline.

### Machine Loops: Buffers, Builders, Frames, and List Cells (`src/pass/loops.ts`, `src/codegen/print-frames.ts`)

`loopsCl` transforms eligible single-def machine bodies in priority order:

1. **Forward string buffer loops (`--report fwd`, `buffer-loop`)**: a def whose recursive ends prepend characters or strings onto a single self-call writes pieces in output order into a growable buffer (`bfwd-con` / `bfwd-cat` in [`src/codegen/forward-string-runtime.ts`](../src/codegen/forward-string-runtime.ts)) and appends the base case at exit. Runs Markdown `to_html` (35 KB) in ~4 ms on a 1 MiB control stack.
2. **Forward-linked `List` cell loops (`--report frames`, `collect-loop`)**: a single-value `List`-returning def whose every non-tail self-call has only a `cons` cell in front of it (`x <> f(t)` with `x` free of self-calls and no rest-of-round continuation) allocates `(cons x nil)` on each round and links it onto the tail pointer — zero heap frames. On `bench/crypto` Poly1305 (1 MiB), this cut runtime from ~290 ms / 2,096 MB to 105.5 ms / 785 MB, and converted 107 defs in the host image.
3. **Heap-frame loops (`--report frames`, `frame-loop`)**: remaining non-tail self-calls along always-evaluated paths (including `let`-bound self-calls like `b = f(right)` followed by a continuation) push only their continuation's free variables onto a heap frame list `$k`, jump to `:loop`, and unwind in reverse order on return. Handles multiple return values and multi-site continuations.
4. **Reverse string builder loops (`toBuilder`, `--report build`)**: a plain tail loop whose jumps prepend characters onto an accumulator via `(bstr-con c acc)` (read nowhere else until return) switches to a back-filled growable buffer (`bsb-con` / `bsb-done`), starting at `""` (0 bytes if unused) and preserving evaluation order and `bstr-store` retention bounds. Cut JSON `to_string` + flatten from 15.6 ms to 1.9 ms.

### Linear Record Cell Reuse (`src/pass/reuse.ts`, `--report reuse`)

Exploits Bend's `is Type` affinity: a single-constructor, non-parameterized `is Type` record has only one owner once destructured.

- **Consumers**: a non-loop def taking such a parameter `p` that reads at least one field of `p` (and uses `p` only for `Field`/`Match` outside lambdas, or returns `p` whole) rewrites returning `Make` ends of the same type into `Fill` (`setf` on `p`'s mutable slots, skipping unchanged self-slots and dropping dead field bindings).
- **Makers & `$r` twins**: a non-loop def that constructs or tail-calls a maker of that record gets a `$r` twin accepting the existing cell as its first argument; consumers tail-calling a maker delegate to its `$r` twin.
- **Safety**: machine lowering's CSE helper (`hold`) deduplicates identical forms only for `Data` values or variables — never for `is Type` records or `Array`s. Disabled automatically under `--arena` or if any reachable emitted def is `@unsafe`.
- **Measured effect**: cut JSON `encode.bytes` round-trip allocation from 289 MB to 148 MB (and in steady state beats `--arena`: 17.83 ms vs 20.01 ms).

### Tail Calls SBCL Preserves (`src/pass/tails.ts`)

At `safety 1`, SBCL checks the return value of a tail call whenever the caller's `ftype` is narrower than the callee's or the call invokes a closure (`funcall`), placing a check after the call and turning a tail jump into a stack frame.

- `tailsCl` marks any def that ends in a closure call, a call to a marked def, or a call on a tail-call cycle whose callee has a different declared return type.
- Marked defs emit `*` as their `defbend` return type (note: `(values t &optional)` still emits a single-value count check) and strip outer `(the ...)` wrappers from tail calls; non-tail callers wrap calls to marked defs in `(the <ty> ...)`. Public entries keep their full `ftype`.
- Keeps CPS programs (`test/fixtures/tails.bend`, 1,000,000 continuations) in O(1) stack. Marks 80 defs in the host image (+0.03% FASL, 1.00x median time).

### Field-Read Typing & SBCL Hardening

- **`readTy` annotations**: SBCL cannot infer element types from `car`, `cdr`, `svref`, pair accessors, untyped struct slots, frame-loop saved vars, or `:shared-slots` mutual loop slots. Wrapping those reads in `(the <readTy> ...)` for scalars, lists, vectors, pairs, functions, fixnum enums, and single-constructor structs dropped the host image's `speed 3` compiler notes from **1,460 to 257** (+0.15% FASL).
- **Per-file optimization policy**: every emitted file carries its own `(declaim (optimize ...))` because SBCL scopes `declaim optimize` to the compilation unit.

---

## 4. Evaluated & Not Built (Measured Decisions)

The following optimizations were analyzed or prototyped with measurements and intentionally left out so future maintainers do not repeat dead ends:

| Idea | What was measured / found | Why not built |
|---|---|---|
| **Monomorphization & HOF specialization (`mono.ts`)** | Census on the host image (`1cd4930`): 43 HOF calls (mostly `:inline` wrappers SBCL already opens), 84 concrete poly calls (mostly one-time table builds + 13 `W64` helpers); 0 HOF calls in `regex`/`json`/`csv`/`hash`/`crypto`. Real targets live in untimed BendHub packages (`gralha-text-scan`, `stelliferous`). | No timed workload can show a gain; see [Influences — Coalton](influences.md#1-coalton-static-compiler-techniques-on-top-of-sbcl). |
| **`W64` as a single `(unsigned-byte 64)`** | FNV-1a 64 over 16.7 MB (SBCL 2.6.10): current two-`U32` `cl:values` = 66.3 ms / 0 B; single `U64` fully inlined = 16.8–18.4 ms / 0 B; single `U64` across a non-inlined call = **107.6 ms / 402 MB** (boxed to bignum past 62 bits); two-`U32` with native 64-bit multiply = 34.3–41.6 ms / 0 B. | Crossing any non-inlined boundary boxes 64-bit words to bignums, and special-casing `bend-kit-hash` defs breaks the rule of only knowing `Base` intrinsics. |
| **`sb-ext:truly-the` instead of checked `the`** | Host image benchmark: median 1.00 / 0.99, FASL -0.6% to -0.85%, same compiler notes. | Negligible gain while dropping runtime safety checks against malformed host inputs. |
| **Literal-argument specialization** | Census: 142 non-inline branch-deciding sites in `image`, 0 unread calls left after `sink`; hand-specialized regex state-machine literals gave median 1.002x across 40 rows. | `sink` and SBCL inlining already fold the profitable cases; state-machine first-round literals barely move runtime. |
| **Direct jump to literal tag in split-sum loops** | Hand-edited regex `bfind`/`dfab` jumping directly to known state arm instead of loop-head dispatch: 0.92–0.96x on 3 rows (+0.2% FASL), a few percent on batches. | Small gain (~20 ns/round already) vs extra `Loop` complexity; SBCL already compiles `(= tag k)` chains to jump tables. |
| **List fusion (deforestation)** | Hand-fused Poly1305 (1 MiB) on top of cell loops: 106 -> 55 ms, 785 -> 376 MB. Strict producer->single-consumer count: 31 sites in `image`, 205 in BendHub. | Open future candidate if a crypto/streaming workload warrants cross-def fusion complexity. |
| **Reverse-accumulated lists linked forward** | Counted on reachable value IR (`image` / BendHub / `bench/text`): 0 / 32 / 0 plain loop accumulators; 3 / 31 / 8 record fields (JSON/TOML/Markdown parsers, ~5% of JSON parse time and 1 MB of 16.8 MB). | Record-field case requires whole-program alias/read analysis across defs for ~5% gain. |
| **Flat-tree SIMD fold (`sb-simd-neon`)** | Prebuilt flat `U32` sum is ~5x faster than scalar scan, but packing an existing struct tree into a flat array costs **2x more than the original recursive fold** (4.02 ms vs 1.99 ms). | See [Influences — Goose & SIMD](influences.md#flat-tree-simd-fold-experiment). |
| **Remaining regex gap vs `cl-ppcre`** | 20,000 short cases: 255 ms emitted Lisp vs ~205 ms `cl-ppcre` (vs ~720 ms Bend native). 58% of time is pattern compilation in `bend-kit`'s persistent binary trie (332 MB nodes) and 1,024-entry DFA table allocation. | Algorithmic/data-structure cost inside the Bend regex package itself, not the emitter. |
| **Loop-converted makers in cell reuse** | `loopsCl` runs before `reuseCells`, so a maker converted into a loop loses its `$r` twin. Checked on the host image: 0 twins lost (8 applied, 2 declined before and after). | Supporting it would thread `$cell` through loop slots for 0 observed hits. |
| **Open minor polish** | Non-word split-sum slots that some constructor leaves empty stay typed `t` (needs per-type dummy value); `sums` does not yet inspect jumps inside `Bool.pick` arms; `collect-loop` for non-`List` constructors requires writable slots. | Low priority; no workload bottleneck observed. |
