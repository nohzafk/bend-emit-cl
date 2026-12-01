# `bend-emit-cl` Technical Reference

`bend-emit-cl` compiles pure Bend 2 cores into Common Lisp packages with type declarations. It reads checked Bend ASTs directly from [`vendor/bend/bend2/bend.ts`](../vendor/bend/bend2/bend.ts) and emits either a self-contained Lisp file for one core or a whole image with one file and package per module, a Base file, and a shared runtime.

---

## 1. Architecture: Compiling Checked `HTerm` ASTs Directly

Rather than maintaining a parallel Bend parser or translating emitted JavaScript back into semantic Lisp, [`src/emit-cl.ts`](../src/emit-cl.ts) uses Bend 2's loader (`Bend.book_load`) for a standalone core or loads the image with `imageLoad`, then checks the book with `Bend.book_valid` and walks the checked `Book` (`HTerm` AST) directly.

This gives the Lisp backend three properties by construction:
1. **Erasure comes from the type checker**: dependent types, proofs, and `Quant = None` (`0`-use) parameters are stripped cleanly (`dom_live`, `fun_live`, `let_live`) without guessing arities or hardcoding `Base` signatures.
2. **Exact type context at every AST node**: lowering uses the checked term types (`ty_adt`, `ty_erased_wnf`), allowing unboxed primitives (`Nat`, `U32`, `F32`, `Bool`) and native containers (`List`, `String`, `Sigma`, `Array`) to lower directly.
3. **Zero JavaScript lowering artifacts**: there are no JavaScript trampolines, `>>> 0` coercions, or UTF-16 code-unit string slicing idioms to undo.

---

## 2. Compilation Phases (`emitCl`)

`emitCl` executes a deterministic multi-pass compilation:

1. **Load & typecheck**: loads the standalone core, its transitive imports and `Base`, or loads Base and every module in the image manifest into one book. The checker validates the whole book.
2. **Pure-core admission checks**:
   - A nonzero hole count in the checked book aborts compilation, even if the hole is not reachable.
   - Live calls to FFI/foreign functions (`def_foreign`, `tld.i !== undefined`) abort compilation.
   - Live calls to `law` obligations (`t.$ === "Law"`) abort explicitly (`bend-emit-cl: a live call into the law ...`).
3. **Pure entrypoint filtering & tree-shaking (`file_book`)**:
   - Public exports exclude top-level `IO` functions (`isIOType`).
   - Standalone emission starts at the root module’s public entrypoints and keeps its public ADT constructors. Image emission starts at every module’s public entrypoints and the runnable non-IO Base definitions not supplied by the runtime, and keeps each module’s public ADT constructors. In both modes `file_book` follows references across imports unless the emitter implements the referenced definition as an intrinsic.
4. **Prepare value-phase bodies**: lower the reachable definitions from checked Bend terms, and run the record rebuild pass once per body. Run the sink pass using value-phase parameter demand.
5. **Specialize calls**: run the product pass and then the cursor pass, which can specialize both ordinary definitions and product twins. Run the sum pass after the cursor twins. Decide inline declarations by the weight of these value-phase bodies.
6. **Lower definitions**: lower the bodies to machine IR and check the unit in the machine phase.
7. **Form loops and reuse cells**: `loopsCl` turns eligible self-calls into loops and can add a reverse string builder. `reuseCells` rewrites eligible record returns. Both update the definition body and check the unit.
8. **Print definitions**: call `showDef` once per definition in order, with any reuse twin directly after its maker. No pass takes or returns a definition's Lisp text.
9. **Package assembly**:
   - Emits `(defpackage ...)` with `(:shadow ...)` if required, `(in-package ...)`, the runtime in the standalone file or in a shared `runtime.lisp` for an image, ADT structs and `deftype` unions, compiled internal functions, and public host-boundary wrappers.
   - Puts `(:from "<def>" "<module>:<line>")` in the header of each `defbend` form (with `(:twin <of> "<detail>")` on pass-generated twins and `:entry` on public wrappers, and no comment line before a def) and writes the same origin table, keyed by the symbol's name as SBCL prints it, to `<stem>.map.json` beside the `.lisp` (`originResolver`, `withOrigins`, `writeOriginMap`). The def comes from the symbol (`FL.ids`, its specialization suffixes, the public wrappers' names); the checker keeps no position for a def, so the line is that of the def's `def` header in the file its module was loaded from, and a def found there not exactly once stops the emit.

---

### The two IR phases

- The unit (`Unit`) holds the phase and tables of definitions, constructors, types, and instantiations. A definition (`Def`) can hold a value body and a machine body; a `Node` is a typed expression or control-flow node. These structures are in `src/ir/node.ts`; IR types are in `src/ir/types.ts`.
- In the value phase the body is erased Bend: calls, matches, bindings, constructors, function values, and tail jumps. Specializations can also use multiple values in this phase. The body does not yet say how to load a field or run a loop.
- The machine phase makes those operations explicit. A variable (`Var`) is an object created for one binding, with a unit-unique ID, a type, and a name hint. References hold the object, not its spelling; the printer assigns Lisp names separately.
- `validate` in `src/ir/validate.ts` checks phase restrictions, which variables are bound, call and jump arity, and the number of values produced and consumed. It checks type compatibility at variable reads, calls, constructor fields, and bindings; it does not check Bend linearity. `unitCheck` aborts emission on validation errors; `BEND_EMIT_IR_CHECK=stats` also reports table sizes.
- Set `BEND_EMIT_IR_DUMP` to a file path to append S-expression records with the definition name, parameter modes, and both bodies. The dump is written during lowering in `src/lower/dup-check.ts` using `src/ir/dump.ts`. It can also contain the input value body before the value passes, and does not show the loop pass's later rewrites.

---

## 3. Data Representations & Host Boundary

| Bend Type | Internal Lisp Type / Form | Runtime Semantics & Boundary Guarantees |
| :--- | :--- | :--- |
| `Nat` | `(unsigned-byte 48)` (`bend-nat`) | Unboxed 48-bit fixnum arithmetic capped at `2^48 - 1` (`281,474,976,710,655`). `nat-chk` signals `"bend: a Nat past the largest immediate 2^48-1"` instead of silent wrap or bignum allocation. Host inputs validate `0 .. 2^53` via `nat-in`. |
| `U32` | `(unsigned-byte 32)` (`bend-u32`) | Modulo `2^32` via `(logand #xffffffff ...)`. Total operations match Bend/JS: div-by-0 returns `0`, mod-by-0 returns dividend, shift `>= 32` returns `0`. |
| `F32` | unboxed `single-float` | Inputs coerce via `f32-round`. Operations give IEEE 754's answers with its traps off, as bend does (NaN, ±inf; see F32 Traps below). `sqrt`, `log`/`log2`/`log10`, `asin`, `acos`, `pow` and `mod` go through `f32-sqrt` … `f32-mod`, which give a NaN where CL would give a complex number or signal, and `mod` is exact as C's `fmod` (`-0` kept, `x mod inf = x`); `log2`/`log10` compute in double, as C does. Division goes through `f32-div`, whose divisor passes through its word (`get-lisp-obj-address`, `%make-lisp-obj`): SBCL derives `(/ x x)` as exactly 1 when it knows `x`'s bounds, so `0.0/0.0` written as literals, or one `Bool.pick` of literals divided by itself, would give 1.0; and it folds a division of constants at compile time, where a zero divisor signals a style warning. Under `#+sbcl`, `f32-bits`/`f32-from-bits` use `sb-kernel` single-float bit conversions, `f32-read-raw` uses `sb-int:with-float-traps-masked (:overflow :underflow :inexact)`, `f32-eq`…`f32-ge` and `F32.to_u32` test each operand with `sb-ext:float-nan-p` before comparing (a NaN on either side: `is_ne` true, the other five false, `to_u32` 0, as bend answers; SBCL's `<`-family signals on any NaN and `=`/`/=` on a signalling one), and `f32-show` searches shortest `0..8`-digit round-trips (`"nan"`, `"inf"`, `"-inf"`, `"-0"`, `"0"`, scientific notation for `ex >= 21` or `ex <= -7`). |
| `Char` | `bend-u32` (Unicode code point) | `bchar` clamps surrogates (`#xd800..#xdfff`) and out-of-range code points to `#xfffd`: a Lisp character must be a Unicode scalar. A known divergence from bend, which keeps any U32 in a Char and prints a non-scalar as `\u{hex}`; the conformance fixtures build Chars only from scalars, and `test/emit-cl.test.ts` (build) checks the clamp. |
| `Bool` | `boolean` (`nil` / `t`) | Compiles directly to Lisp truthiness (`False` -> `nil`, `True` -> `t`). |
| `List<T>` | `list` (`cons` / `nil`) | Native proper Lisp lists with zero wrapper overhead. |
| `String` | `bend-string-val` | Flat `(simple-array character (*))`, `bstr-slice` cursor, or `bstr-cat` binary rope; flattened via `bstr->string` at public return boundaries. |
| `Sigma<A, B>` | `tuple` struct | Immutable `(:read-only t)` frozen struct (`make-tuple`, `tuple-fst`, `tuple-snd`). |
| `Cmp` | `bend-cmp` | Frozen structs with `sb-ext:define-load-time-global` singletons `+lt+`, `+eq+`, `+gt+`. |
| `Word` | `bend-word` (`wnil` / `wcon`) | Frozen immutable structs for balanced bit-word literals (`+wnil+` load-time global). |
| `Array<T>` | `simple-vector` | Power-of-two node vectors (`array-new`, `array-node`, `array-set`, `array-get`, `array-swap`) using power-of-two index masking. A known divergence from bend, which shares an array's subtrees: `Array.new(T, d, x)` is 2^d slots here, so `array-new` signals `bend: Array.new of depth D …` before allocating when 2^D slots reach `array-total-size-limit` or their words exceed `(sb-ext:dynamic-space-size)`; below that, heap exhaustion from memory in use is still possible. `test/array-limits.test.ts` checks the error. |
| `Maybe<T>` (`Base`) | `none` + niche `Some` | `None` is a frozen empty `defstruct` singleton `+none+` (`define-load-time-global`). Where `T` cannot hold `none` or `$some-box` (`directMaybeElem`), `Some{x}` lowers directly to `x` (0 bytes allocated) and reading its field lowers to `(the <readTy> m)` or `m`. Nested `Maybe` and `any` wrap `none` or `$some-box` in an internal frozen `$some-box` struct; `(deftype bend-some () '(not none))` and inline `make-bend-some`, `bend-some-p`, `bend-some-value` keep host calls and `typep` exact. |
| Fieldless ADTs | `(integer 0 (K-1))` | Pure fieldless ADTs (`isEnumAdt`) lower to fixnums `0 .. K-1` in declaration order: `Make` prints the literal integer, `Match` tests `(eql x <k>)`, struct slots of such a type carry `:type <adt>` with default `0`, and `(deftype <ctor> () '(eql <k>))`, `+<ctor>+` (`define-load-time-global`), `make-<ctor>`, and `<ctor>-p` stay defined for host callers (`etypecase`, predicates, constants). |
| Other ADTs | `defstruct` + `deftype` | Constructors with fields emit `defstruct`s followed by `#+sbcl (declaim (sb-ext:freeze-type <sym>))` (`--debug` included). `clSlotDefault` supplies slot initializers; `slotDeclared` and enum field checks determine which slots get `:type` declarations. Slots are `:read-only` unless their cells are reused. Nullary constructors of mixed sum ADTs emit a frozen empty `defstruct` and a typed `sb-ext:define-load-time-global +<sym>+` singleton. Multi-constructor ADTs emit `(deftype <name> () '(or ...))`. |

### Public Wrapper Conversions (`host_in` / `host_out`)

Internal functions assume native Bend representations (`bend-str` slices/ropes, coerced `single-float`, validated fixnum `Nat`). Public wrappers normalize boundaries once on entry and exit:
- `host_in`: applies `nat-in` to `Nat`, `f32-round` to `F32`, and `str-in` to `String`.
- `host_out`: applies `bstr->string` to returned `String` values, ensuring flat `(simple-array character (*))` strings leave the package boundary even when internal computation produced a slice or rope.

### F32 Traps (`ieee-floats`, `f32Work`)

- **What:** SBCL starts with the `:overflow`, `:invalid` and `:divide-by-zero` float traps on, so `0/0`, `inf - inf`, `1/0` and an overflowing `+`/`*` signal where bend gives NaN or inf. A public function that can reach F32 work runs its body (including `host_in` and any arena dispatch) under the runtime macro `ieee-floats`, which is `sb-int:with-float-traps-masked` of those three: one switch of the float modes per public call, none per operation.
- **When:** `f32Work` takes the defs that do an F32 primitive (`CL_OPERATIONS` `f32_*`) and every def that reaches one through a call or a function value, as a least fixpoint over the call graph. In an image the analysis follows the same references across modules and into Base. A public function that takes an F32 from the host is wrapped too: `f32-round` of a double past the largest F32 overflows. Other public functions do not mask the traps.
- **Coverage:** the public wrapper passes host values; a function-typed result becomes further public parameters when arity hoisting exposes its lambdas, `arena-call` runs on the same thread, and Base and other packages' functions run inside the importer's entry. A closure inside a result (a `List` of functions) runs when the host calls it, outside the mask: there F32 arithmetic still signals. For that reason `f32-eq`…`f32-ge` and `F32.to_u32` keep their own NaN tests; under the mask the plain comparisons give the same answers, signalling NaNs included.

### Arena Calls (`--arena`)

A manual flag; the emitter does not choose it. When it can pay and what was measured: [`arena.md`](./arena.md).

With `--arena`, the wrapper of an eligible public function runs the internal call in an SBCL arena (`sb-vm:new-arena`): memory the collector does not manage, emptied after the call. The internal call allocates in the arena; argument conversion and the copy out of the arena run outside it.
- **Eligible:** `arenaBar` accepts the scalar types in `ARENA_SCALARS`, strings, words, and types whose live fields are eligible. It checks list elements and array result elements recursively. An input array can only hold scalars: an in-place update to an input array of pointers could store an arena pointer in a heap object. Functions and types the emitter cannot see through keep the wrapper on the heap. The CLI prints which functions stay on the heap and why.
- **Result:** `arena-out` copies every part of the result that lies in the arena to the heap; a non-string part on the heap, such as a record argument handed back, stays as it is. When copying visits a string slice or rope it flattens it; a flat string already on the heap is returned unchanged. A part reached twice is copied once and shared, as it was in the arena (a table from each arena object to its copy); copying it per reference would grow a result that reuses a value exponentially. A function in a result is an error.
- **Arenas:** a pool, shared by threads. A call takes one, and gives it back emptied. A call that does not return sets its arena aside unemptied, because a condition signalled in it lies in it, and so does whatever a `handler-bind` handler or the debugger allocates while the call signals: they run inside the call. `arena-reclaim` frees those arenas; the host calls it once it holds no such condition and nothing a handler made, or makes those under `sb-vm:without-arena`.
- **Nesting:** a public function, or `arena-call`, called while an arena is current runs in that arena.
- **Checking:** with `*arena-check*` true, each call collects the heap and fails if a heap object still points into its arena, before the arena is emptied. Slow; for small tests: a full collection and heap search on every call makes a whole harness miss its timing checks, and the host-app harness hangs with it on. (`sb-vm:c-find-heap->arena` sees nothing in an arena once it is rewound.)
- **Limits:** `*arena-size*` (64 MB, kept), `*arena-growth*` (256 MB per extension, freed after the call), `*arena-extensions*` (255). On ARM64 SBCL a call that needs more than the limit ends the process. `*use-arena*` nil runs every function on the heap.
- **Runtime:** the arena code is in the runtime only where SBCL has arenas (feature `:bend-arena`); elsewhere `arena-call` is a plain call. `bstr-flatten` caches a flat string into a heap rope on the heap, never in the arena.

### Filling In a Record Instead of Making One (`pass/reuse.ts`)

A value of a record declared `is Type` (one constructor, no type parameters) is never copied: Bend is affine, and a `Data` value cannot hold one. So a function that takes such a parameter apart holds the only reference to its cell once the fields are read, and can fill that cell in instead of making a new record.

- **The rule it relies on:** no emitted def uses a non-`Data` value more than once. Bend checks this for every def but an `@unsafe` one, whose `+` binders form at any kind; the emitter checks those itself (`dup_check`) and stops with `@unsafe def f uses x (T) more than once: duplicating a non-Data value is not supported`. A use is an occurrence, a match on the variable, or, in an arm, the variable rebuilt from the fields the arm bound (how Bend's parser writes a later mention of a matched variable). Uses add along a path and take the larger across the arms of a match and of `Bool.pick`; a use inside a lambda counts once, since the closure is linear itself and using it twice is caught on its own variable. `Data` is what `ty_data` says or what Bend's kinding checks at `Kind(&2)` (a type parameter declared `Data`). A Base def that breaks the rule (such as `Array.fork`) is emitted as a function that signals, so the image can still include Base.

- **Consumers:** a non-loop def can fill its first qualifying parameter `p`. It must read at least one field of `p`. Every use must be a plain `Field` or `Match` on `p` outside function values, or an end that returns `p` whole. An end that makes a record of the same type becomes a `Fill`: the printer computes the arguments before storing them with `setf`. It skips a slot whose argument is a variable bound to that slot of `p`, and the pass removes the field binding if nothing else reads it.
- **Makers and twins:** a non-loop def returning a record is a maker if an end makes that record type or calls another maker. A consumer or twin ending in a call to a maker calls its $r twin with the cell as the first argument. `reuseCells` registers each requested `Def` with `headTwin` and returns the map from makers to twins. A twin inherits its maker’s inline membership, expansion and size in `C.INLINE`; the printer computes `notinline` and `ignorable` from the twin’s own body. Ends that neither make a record nor pass the cell to a twin are unchanged.
- **Two values, two cells:** Machine lowering’s `hold` binds a form once when the same text is already bound in the scope, which makes two values one Lisp object. It does so only for a Data value (by the kind of the term's type: an annotation, a literal, a constructor, a full call of a def), or a variable. Two `mk(k)` records or two `Array.new` arrays stay two objects, since either may be updated in place.
- A type's ftypes name the type (its own `deftype` when the constructor has another name); both names lead to the constructor's struct.
- **Ends** are found through `Let` and `BindValues` bodies, `Match` arms, both `Bool.pick` branches and the value of `the`. The reuse fixture includes `(setf (c-buf $cell) $u0 (c-n $cell) $u1 (c-w $cell) 0)`.
- A reused type's slots are emitted without `:read-only`. A record passed in by the host is filled in, as an `Array` passed to `Array.set` is: the host must not use a value after passing it in.
- **Off:** with `--arena` (a heap cell must not come to point into an arena), or when a reachable emitted definition is `@unsafe` (it may use a Type value twice). In an image, only definitions reachable from the manifest modules count: a Base definition reached by none of them does not disable reuse. If one module reaches such a definition, reuse is off for the whole image.
- **Report:** `--report reuse` prints a line per parameter of a reused type that its def reads a field of, where the def returns a record of that type it builds (makes one, or calls a def that returns one): the cell filled in, or the check that stopped the pass there. A type from another package is no candidate: the pass does not know it as a reused type.
- **Effect:** the hub's json writer `W` would make a new record per byte written. For JSON `encode.bytes`, the fastest heap-mode CL call takes 6.518 ms and conses 6.3 MB. csv and markdown have no such type.

### Products Kept in Their Parts

The product pass in `src/pass/products.ts` works on pairs and on one-constructor Data records represented by structs. It follows constructor results and pair-producing primitives through return paths and calls to find how deeply a result is made of product parts. It follows uses through matches, calls and self-jumps to find how deeply a parameter is only read in parts. The result analysis grows from no parts; the parameter analysis starts with the parts allowed by the type and drops those that have a use it cannot split.

- A call can request a twin that takes fields instead of a product, returns fields as multiple values, or both. The signature and twin machinery is in `src/pass/sig.ts` and `src/pass/twin.ts`. The regular definition remains for callers that need the boxed signature. Product normalization in `src/pass/normal.ts` lets a producer and consumer meet across local bindings.
- A value read whole cannot be treated as only read in parts. The pass creates at most eight twins per definition (`VARIANTS`). Non-Data records do not qualify as record products.
- In the pairs fixture a producer returns two values and the consumer takes them as separate arguments:

```lisp
(multiple-value-bind (_t_0 _t_1) ($min_max$mv _a_0 _b_0) ($spread_of$s0 _t_0 _t_1))
```

### A Sum Passed as Its Tag and Fields (`pass/sums.ts`)

A loop can make a sum record each round only for the next round's match to take it apart. The
value-phase sum pass gives the loop a twin that takes the constructor tag and field slots as
separate parameters. The tag is the constructor’s number within its type. The match reads the
tag, and its arms read fields from the slots. The original entry takes the record apart once and
calls the twin. A def that makes a next state can return the
tag and slots as multiple values instead. A def that takes the state can take its parts if it only
matches on them, returns them or passes them on.

Constructors share slots by kind: `Nat`, `U32` and `Char` each have their own kind, and other fields
share slots of type `t`. Fields are computed in constructor order before they go to slots; unused slots
hold zero. The pass allows at most 6 slots besides the tag, 4 twins per def, and 12 attempts with
restarts.

A twin is made only if the value never needs to be a record. There is no twin if the value is a
field of another constructor, an argument of a def without a suitable twin, read by a function
value, or read whole by an arm of the match. Only a parameter that some round makes anew is split,
whether the jump passes a constructor or a call’s result. A loop that only walks its input is left
alone. The emitter explicitly skips `Maybe`. `List` has
its own IR type, not the ADT type the pass looks for.

On Apple M3 Max with SBCL 2.6.10, `bench/text` JSON `parse.bytes` went from 7.95 to 7.29 ms and
from 35.4 to 16.8 MB per call. A hand-written version of the JSON loop reached 16.7 MB. JSON
`encode.bytes` went from 6.3 to 4.1 MB, and CSV parse from 21.6 to 20.3 MB, with no change in time
for either. Markdown was unchanged. On an 81-module image, the pass applied to 17 loops and declined
41. The median time ratio across 85 benchmark cells was 1.00; regex allocation was 1.3–3.8% lower,
and the fasl was 0.68% larger.

On that image, five literal-search regex rows measured 5–15% slower with the pass on, though they
run no loop the pass changed and their hot function's code is identical; the difference did not
reproduce in a smaller image and is attributed to code placement, which was not measured directly.

---

## 4. Control Flow, Tail Loops, Lambdas, and Scope Hygiene

### Arity Hoisting (`fun_of`, `def_raise`)

Bend definitions frequently bind leading arguments inside nested `match` expressions or return curried lambdas (`f(k: Nat) -> Nat -> Nat: (x) => ...`). `def_raise` counts lambdas exposed under outer `Lam`/`Mat` wrappers up to the checked telescope arity so those functions compile as flat multi-argument Lisp `defun`s instead of allocating intermediate closures per call. Higher-order closure values compile to `lambda` / `funcall`.

### Machine Lowering and Tail-Call State Machines

`bodyValues` makes the value bodies. `bodyMachine` lowers those bodies, turns pattern fields into reads where used, and builds the loop arms for tail jumps. `show` prints machine nodes; `showDef` prints the definition and its declarations.

`loop_of` identifies strongly connected groups under tail calls. A plain loop is a `cl:prog` with a `:loop` label. A jump updates registers simultaneously with `cl:psetq` and goes back to the label. A mutual loop also sets `$pc` to choose the next arm. A mutual loop that one of its defs can run alone becomes that def's plain loop (`pass/merge.ts`): each jump to another def is that def's body, a variable argument in the parameter's place and any other argument where the body reads the parameter, so the merge itself evaluates nothing the source would skip. The passes that take a loop of one def (cursors, products, builders) then apply; Base's `String.starts_with.go` and its `.if` are such a loop. The other defs stay, as defs that call the one. A loop where bodies call more than one def, or where an argument would be read twice on one path, stays mutual. The loops fixture includes:

```lisp
(cl:progn (cl:psetq $0 0 $pc 1) (cl:go :loop))
```

### A Record Rebuilt From Its Own Fields (`src/pass/rebuild.ts`)

Base's `Bytes.concat.total` takes each `Bytes` apart and passes `Bytes{l, buf}` on: a `Make` of `Bytes` whose arguments are the variables the arm of the `Match` bound to the two fields. That is a copy of the matched value.

- **When:** a `Make` of a constructor `X` where argument `i` is a variable that names field `i` of one matched variable `v`, in the arm for `X` of the `Match` on `v`. A name for a field is the variable the pattern binds, or a `Let` of one. The constructors are the emitted structs with fields (no native type, word or runtime struct). A sum type's constructors are separate, so `SA{x, y}` taken apart and made into `SB{x, y}` is a new record.
- **Why it is the record:** the pass is on the value phase of the IR, where a variable is bound once and holds one value, and the arm is entered only when `v` is an `X`; so the fact holds wherever the names are in scope, in a function value too. A Data record is never written into, so the copy and `v` are one value however often they are used.
- **A record that is not Data** may be written into by whoever holds it (the machine-phase Cell Reuse Pass), and Bend lets a def make one from copyable fields as often as it likes: `r.both(r.inc(R{n, w}), R{n, w})` is two records, and `r.inc` filling in the first must not show in the second. So for such a type `v` stands for at most one make on any path through the def (the arms of a `Match` are different paths; anything else counts as one path), and for none in a function value, which may run again. A make `v` stands for whose argument is a record another variable stood for counts for both. With one make, `v` has no other holder: the `Match` was its one use.
- **What:** the `Make` becomes `v`. The arguments are replaced first, so a record in a record, both made again as they were (`Cursor{Bytes{len, buf}, pos, start, end}`), is the outer one. A field's name that only the replaced makes read is marked unread, and the machine lowering reads no field for it; a `Match` on a field, of a type with one constructor, whose arm then reads nothing it binds is replaced by its arm. The pass runs once on each def, on the value phase. An argument that would rebuild a record is a variable instead, and the value body weighs less where the inlining limits measure it. A hole of the Heap Frames Pass that rebuilt the record reads `v`: a frame pushes one value, and the unwind makes no record.
- **Reuse:** a parameter whose record a branch now hands back whole can still be a consumer for Cell Reuse: an end that is the parameter itself is the end that would have filled it in with its own slots, so the other ends still fill it in.
- **Where:** 3 makes in the CSV workload (in Base’s `Bytes.concat.total` and in the CSV encoder and parser), 4 in JSON, 14 in Markdown, and 95 in Base.
- **Result:** the fastest heap-mode CL call of CSV `parse` conses 21.7 MB; the allocation census for that op counts 160,000 `BYTES`.
- **Report:** `--report rebuild` prints a line per make whose every argument names a field of a record of the same constructor: the record it is, or why not (fields out of order, or from more than one record; a record that is not Data made more than once on a path, or in a function value). A matched value the source gave no name is named as the field it is (`field bytes of c`). A make from another constructor's fields gets no line.

### The Machine Loop Pass

The machine loop pass follows the ends of a definition through lets, match arms and conditional branches. It tries a forward buffer loop first (see Forward String Loops), then plain jumps and heap frames, and makes a loop whose frames would all hold a list cell a loop of linked cells. It works on the machine tree and leaves a multi-definition loop as it is.

- A call at an end becomes a plain jump. If the call is inside work that always evaluates it, a jump can save that work in a heap frame. The frame holds the values of the free variables the continuation needs from this round. The loop evaluates the next round, then applies the saved continuations in reverse order. A call under a conditional operand that need not run, or a function value is not moved by this rule. Calls the pass cannot move remain calls on the control stack.
- A call whose answer is bound to a name on the way to an end, `b = f(right)`, is such a jump too: its frame's continuation is the rest of the round. That rest ends as a round does: in a value, which is the answer the next frame takes, or in a jump of its own, with a frame or without. So a walk that looks at the left branch only when the right one gave nothing keeps one frame for the right branch and goes round for the left one, and a def that binds two calls of itself keeps both on the heap.
- A loop of a def whose result is a `List`, that gives one value, and whose every frame's hole is a list cell in front of the result, `x <> f(t)` with `x` free of calls of the def and no rest-of-round frame, keeps no frames (`Loop.cells`, `Jump.cell`). Each such jump makes its cell `(cons x nil)` in the round and links it into the last cell's tail, or makes it the first; a round that ends in a value puts that value in the last cell's tail and the loop returns the first cell, or the value when it made no cell. `x` is evaluated in the round, in source order, before the jump's arguments, where a frame would evaluate it after the call returns, last element first; the values are the same. Holes of other constructors, loops that give several values, and loops with holes of mixed kinds stay frame loops. `showCellLoop` in `src/codegen/print-frames.ts` prints it; the cells are the loop's own until it returns, so no one sees a tail set. `--report frames` says `applied, as list cells linked forward, no frames`.
- `src/codegen/print-frames.ts` prints the frame stack and unwind. A frame can save no values, a single value, or multiple values; where there is more than one continuation shape the unwind dispatches by site. A result already represented as multiple values can stay in separate registers. The frames fixture includes a push of one saved variable before a jump: The frame list holds anything and the result variables start as `nil`, so the read of a saved variable taken off the list and of a result variable in a hole is wrapped in `the` where `readTy` gives a type.

- **A recursion of known depth (`src/pass/bounded.ts`).** A def has a fuel parameter when its body is a match on a `Nat` parameter, some call of the def by itself is no tail call, and every call of it by itself passes the predecessor that match gave. A call from another def that writes the fuel as a literal of at most 256 (`DEPTH`) goes to a twin, `<def>$st`, whose calls of itself are Lisp calls on the machine stack: no frame is allocated. The def itself stays a frame loop for every other call (a computed fuel, a larger literal, a caller outside the unit), so a call of any depth still ends. A def gets a twin only when no def it reaches, itself included, applies a function value, calls the def again, or holds another call that names a fuel (a jump to another def of a loop counts as a call of it), and its body is at most 200 nodes: a twin's levels are never on the stack under another twin's. A twin computes a call's arguments in written order; the frame loop computes the call of itself first, so where two of them fail the two may report different limits. `BEND_EMIT_BOUNDED=0` turns it off. On the regex benchmark's 20,000 short cases: 286 to 274 ms, 1,446 to 1,253 MB; the 5,000 medium cases, 150 to 138 ms. The image has 9 twins and its fasl is 0.03% larger; BendHub's pure packages have 331. A level of the widest body the limit allows took 1.5 KB of stack, 2.9 KB in a `--debug` build.
```lisp
(cl:progn (cl:push _x_0 $k) (cl:psetq $0 _t_0) (cl:go :loop))
```

- **Where:** csv's `Bytes.concat.total`, 26 sites in markdown (17 of them in multiple-value twins).
- **Result:** csv's big input conses 119.578 MB. The Rebuild Pass, which runs first, gives the hole the `Bytes` itself, not its two fields: one value a frame.

### A Small Def's Body At Its Call (`pass/sink.ts`)

Bend chooses with `match` only, so a choice between a value and a longer computation is a helper def that matches on a `Bool`: `find.pick(String.eq(n, m), h, find(n, t))`. The helper does not read its last parameter on every path, and the argument there is what the caller would rather not compute: the rest of a search, the text of an error. As an ordinary call, the search computes that argument before the helper can choose whether to use it.

`sinkCalls` runs on the value phase using the parameter demand analysis in `pass/strict.ts`. Where a call passes a computed argument to a parameter the callee does not read on every path, and the callee is small (weight 24 at most), is no loop and does not call itself, the callee's body takes the call's place:

- an argument that is a variable takes the parameter's place by name, and a constant is written at each read;
- a computed argument of a parameter every path reads is bound ahead of the body, in the order of the arguments;
- a computed argument of any other parameter is put at the body's read of it, so it is evaluated only if that read is reached.

The call is left as it is when a run of the body reads such a parameter twice or reads it in a function value (the argument would be computed twice). An argument every path reads may call the def being rewritten: `join(walk(right), walk(left))`, where `join` reads its second only when the first gave nothing. It is bound ahead of the body like any other, and the machine loop pass makes that binding a frame whose continuation is the body. A def takes 16 bodies at most. Nothing is computed that the call would not compute, and each argument is computed once at most.

A helper may take the longer computation as a function and call it: `List.any.if(u => List.any(f, t), f(h))`. With the helper's body at the call, the function is called where it is written; `applied` replaces that call with the function's body, its arguments bound first. No closure is made.

A call of the def itself that now ends a path, also as the second operand of `Bool.and` or `Bool.or`, is a jump: the searches above are loops that keep no frame.

- **Where (the host project's image, 81 modules):** 271 defs; in 44 of them a call of the def itself now ends a path.
- **Past result with lazy parameters:** places that made a thunk 416 → 270, places that made a closure 55 → 38, defs that were loops 455 → 516 with none lost; `toml parse` allocated 50.7 → 46.5 MB; fasl bytes −2.6%. The image benchmark's 29 rows, in alternating runs, had median 1.00 and range 0.88 (`toml parse`) to 1.08; the three rows past 1.04 were 4 ms regex searches whose loop is the same text in both images.
- **Not done:** where the helper's selector is a constant at the call, the arm not taken is still written, and SBCL notes that it deletes it (32 notes in the image).

### Tail Calls SBCL Keeps (`pass/tails.ts`)

A call that a function ends in is a jump in SBCL only when nothing is left to do after it. The ftype of a definition says its result, and SBCL checks a value against that where it cannot tell: the value of a call of a function value (its type, and that it is one value), or of a definition whose own declaration says less. That check runs after the call returns, so the call leaves a frame. A program in continuation-passing style, which Bend's native compiler runs in constant stack, would then exhaust the control stack: `test/fixtures/tails.bend` runs a million continuations.

`tailsCl` runs on the machine bodies after the loop and reuse passes. `ends` gives the nodes a body ends in: through a let, the arms of a match, both ends of a choice, the second operand of `and` and `or`, a declared type, and the rounds of a plain loop that leave it. A round of a loop with frames, cells or a buffer ends in the loop. A definition is marked (`Def.anyResult`) when it ends in:

- a call of a function value;
- a call of a marked definition;
- a call of a definition whose declared result is written differently, when the two are on a round of tail calls. Off such a round the check leaves one frame, whatever the input, and the declaration stays.

`showDef` writes the ftype of a marked definition with the result `*`. `(values t &optional)` does not do: SBCL checks that the call gave one value. The pass then changes the bodies:

- Each call of a marked definition that is not what a function ends in is wrapped in `(the <result type> …)`, so the caller knows the result type omitted from the declaration.
- A declared type around the call that a marked definition or a closure ends in is removed: it would be the same check after the call.

A public entry keeps its full ftype: the host gets a checked value, and the entry is not on a round of tail calls. On host-app's image 80 definitions are marked (the TOML date and time readers, which pass a continuation; `Maybe.bind`, `Result.bind` and the list predicates of Base; `cascade`). Fasl size is 0.03% larger, the speed 3 compiler notes are the same, and the image benchmark's median time is 1.00 with the same allocation.

### Pattern Matching & Scope Hygiene

- **Constructor & literal dispatch (`mat_rows`, `mat_lits`, `mat_ctrs`)**: fieldless enum constructors compare via `(eql s <k>)`; structs (including nullary constructors of mixed sums) check `(<ctor>-p s)` against frozen `defstruct` layouts; `Nat` successor patterns subtract constants (`nat_peel`); literal ranges and values dispatch via `cl_lits_cond`; empty types (`Efq`) emit unreachable branches.
- **Literal rows that leave (`lits_spare`)**: Bend checks a matched word a bit at a time, so `mat_lits` gives, beside the row of each literal, a row with the default arm at each place the bits stop short of a literal: `(= (logand w 255) 128)` after `(= w 128)`. Such a row leaves when its arm is the last row's and no later row that stays takes a word it takes: those words then reach the last row. What is left tests each literal once, `(= w k)`, and holds the default arm once. SBCL compiles a chain of `(= w k)` over literals that lie close together into one table lookup, and a masked test in the chain keeps it a chain. Literals far apart stay a chain, shorter by the masked tests. The spare-row rule preserves rows with field bindings and does not run on a `Nat` match or one whose default arm binds a field.
- **A literal match as a vector (`lits_table`)**: when a non-loop `U32` match has at least eight remaining nondefault rows (`LITS_TABLE_MIN`), all full-width literals with constant arms and no bound fields, and the default binds no fields, the match can become a table read, as in `(if (< _i_0 8) (aref **lits-d48385c4b619604e** _i_0) 99)` from the lits fixture. A literal that is missing reads the default arm, when that arm is a constant too and at least half of 0 to n-1 is there; with none missing the default arm may be any form. The vector is a `sb-ext:defglobal` under `; ---- Tables ----`, a `(simple-array (unsigned-byte 8|16|32) (n))` by its largest value, declared so, and named by a hash of its contents: `defglobal` sets a name once in an image, so a core emitted again and loaded over itself never gives other contents a name it already holds, and two matches with the same arms share one vector. The gain is the def's size, not the read: a def that is one `aref` is inline like any small def, where a def holding a `cond` of n arms is a full call compiled at `speed 1`. A match that fails these tests stays a conditional dispatch.
- **Unused binding suppression (`ignorableBinds`, `rest_use`)**: unused variables bound in `match` arms or proof-carrying telescopes are suppressed or annotated with `(declare (ignorable ...))` so SBCL emits zero unused-variable style warnings.
- **Short-circuiting `Bool.and` / `Bool.or`**: compiled directly to Lisp `(and ...)` / `(or ...)` lexical special forms.

---

## 5. When a Value Is Computed

An expression is computed when control reaches it, as in Bend's compiled programs (`bend file.bend` on a `main` that returns `IO`, and `bend file.bend -o x`): a binding's initializer, a constructor's field, every argument of every call and the next values of a loop's round, read or not. Every parameter is a value and is declared at its type. Control does not reach an arm a `match` does not take, the body of a function value before it is called, the second operand of `Bool.and` or `Bool.or` once the first decides, or the side `Bool.pick` does not take. README, "The value is Bend's; where a limit is met may not be", is what a program can count on; `docs/eval-timing-review.md` is why, and `docs/eval-timing-checks.md` what was checked before.

The emitter can leave out a value nothing reads: the sink pass puts a small helper's body at its call with an argument at the one place the body reads it (section 4), a field nothing reads is not read, and a record made only to be taken apart is not made.

**Past benchmark results with lazy parameters:** the fastest heap-mode CL calls of `bench/text/bench.sh` took 8.867 ms and consed 21.7 MB for CSV `parse`, 14.060 ms and 31.1 MB for CSV `encode`, 10.800 ms and 35.4 MB for JSON `parse.bytes`, 6.518 ms and 6.3 MB for JSON `encode.bytes`, and 4.025 ms and 21.2 MB for Markdown `to_html`.

---

## 6. Strings, Rope Concatenation, and Cursors

### Runtime String Representation (`bend-str`)

1. **Flat `(simple-array character (*))`**: canonical representation at host boundaries.
2. **`bstr-slice` (`base`, `start`, `len`)**: O(1) slice cursors for non-copying string tails and substring views.
3. **`+ascii-strings+`**: pre-allocated 128-entry cache of 1-char strings for ASCII code points `0..127`.
4. **`bstr-store` copy-on-escape**: a slice stored in a constructor field or a list is copied into a right-sized array when it is under a quarter of its source, so a stored slice keeps alive at most four times its own length. A longer slice is stored as it is: a parser that keeps the rest of its input in a field would otherwise copy that rest at every step. A `String` inside a returned structure can therefore be a flat string, a slice or a rope; read it with `bstr->string`.
5. **`bstr-cat` binary ropes (`+bstr-link-min+ = 64`)**:
   - Concatenations below `+bstr-link-min+` copy into a flat simple string immediately.
   - Larger concatenations create an O(1) `bstr-cat` rope node; `bstr-flatten` / `bstr->string` materializes a rope into one string without recursion. It fills the string from the back: a node with one side already flat copies that side into place and goes on into the other, so a chain built on either side is walked with no stack at all. Only a node with two unflattened sides pushes one of them, so flattening a chain conses nothing but its string.
6. **Head of a rope**: both sides of a `bstr-cat` are non-empty, so `bstr-head` reads the first character of its leftmost leaf without flattening it. An output built in reverse by prepending, whose head is read at every step, stays linear. `bstr-con` puts an ASCII character before a long string as the shared one-character string from `+ascii-strings+`, not a new one.
7. **A character put back**: `bstr-con` given a slice whose source holds that same character just in front of it returns the slice one character longer, of the same source. A reader that takes a character off its input and hands the input on as `SCon{c, rest}` therefore links nothing; the rope it made before was flattened, a copy of the whole rest of the input, by the next cursor walk over it. Any other slice `bstr-con` stores first (`bstr-store`), so the link or the copy it makes holds no source four times its length; the emitter writes no `bstr-store` around the rest of an `SCon` itself.

### String Builder Loops (`toBuilder`)

A self-tail loop that builds a string one character at a time, such as `Bytes.to_string` walking its bytes from the end, sets an accumulator parameter to `(bstr-con c acc)` at every jump. In the rope form each round makes a `bstr-cat` node, 48 bytes per character, and the chain stays alive until it is flattened.

- **When:** every jump of the loop sets the parameter so, and the loop reads its value nowhere else but in its returns (not inside a lambda there). One loop may have several such parameters. `toBuilder` in `src/pass/loops.ts` works on the machine-phase `Loop` of a def: it leaves a loop of several defs, a loop with frames and a forward buffer loop as they are.
- **What:** the loop gets two slots of its own after the def's parameters (`Loop.own`): the buffer and where its characters start. Each jump gives them their next values from `bsb-con`, which fills the buffer from the back and doubles it when full; what the jump evaluated before the character is still evaluated before it. The buffer starts as `""` and gets 16 characters at the first `bsb-con`, so a call that adds no character allocates nothing. The parameter keeps the string the call started with. A return binds `(bsb-done buffer start acc0)` once and reads that: the buffer's characters joined in front of `(bstr-store acc0)`. `bstr-store` is there for the same reason `bstr-con` calls it: a short slice of a large string is copied, so the result never keeps the large string alive. The jump still sets the parameter to itself through `(cl:progn (multiple-value-setq ($3$sb $3$sp) (bsb-con $3$sb $3$sp _h_0)) $3)`, as in the cursor fixture, so each character is computed where it was among the other arguments.
- **Report:** `--report build` prints a line per parameter of a loop that a call of itself in tail position sets to `(bstr-con c x)`: applied, or the check that stopped it.

### Forward String Loops

A definition whose recursive ends put characters or strings in front of one self-call can write the pieces into a buffer in output order. The machine loop pass recognizes that case before trying frames. A nonrecursive end supplies the remaining string. A self-call bound by a let can be used if it is the suffix at the ends below that binding, with any pieces computed at the let still computed there. A use of the self-call outside the suffix position, or a definition whose loop runs several definitions, rules out the buffer loop.

`src/codegen/print-frames.ts` prints a buffer loop with local buffer and position registers. The helpers in `src/codegen/forward-string-runtime.ts` append characters or strings, grow the buffer when needed, and finish it with the nonrecursive end. The generated file includes these helpers if it uses a buffer loop and embeds its runtime; the separate runtime file includes them too. The fwd fixture writes a character before updating the loop's arguments:

```lisp
(multiple-value-setq ($fb $fp) (bfwd-con $fb $fp (the bend-u32 (if (= _v_0 0) 63 _v_0))))
```

- **Where:** the Markdown benchmark and Base's `String.take`, `String.repeat`, `String.join.go`, `String.concat`, `String.from_list`, `String.to_upper`, `String.to_lower`.
- **Result:** markdown runs with a 1 MiB SBCL control stack; the fastest heap-mode CL call of `to_html` (35,550 bytes) takes 4.025 ms and conses 21.2 MB.

### String Cursors

The value-phase cursor pass in `src/pass/cursor.ts` keeps a string as a flat string, a starting index and an end index. It can specialize a walker that passes its tail back to itself, or a reader that only tests, reads or passes the cursor in supported ways. It excludes definitions in multi-definition loops. It makes at most eight cursor twins per definition (`CUR_TWINS`). A reader whose uses require a boxed string cannot stay a reader; a walker can reconstruct the slice at a use that needs it.

- A walker entry takes the string apart once; the twin's loop updates the indices without allocating a slice per character. A reader keeps its ordinary entry and is called in parts where the caller has the cursor. The analysis jointly rules out reader parameters whose uses cannot stay in parts and results that are not a suffix of one cursor (or empty). A suffix result can be returned as an index instead of a string.
- A call to the `lead.go` cursor twin takes this shape:

```lisp
(multiple-value-bind (_s_b_0 _s_i_0 _s_e_0) (bstr-span _s_0) ($lead_go$cur0 _s_b_0 _s_i_0 _s_e_0 _hit_0 _c_0 _n_0))
```

---

## 7. Common Lisp Symbol & Package Hygiene (`symtab`, `CL_LOCKED_SYMBOLS`)

Common Lisp's reader defaults to case-insensitive symbol interning and SBCL locks the `COMMON-LISP` package:
- **Collision avoidance (`symtab`, `CL_LOCKED_SYMBOLS`, `CL_RUNTIME_SYMBOLS`)**: checks constructor symbols, maker, predicate, nullary singleton and slot accessor names against ANSI CL locked symbols and runtime helpers, disambiguating with module stems, `bend-*`, or numbered suffixes, and declaring `(:shadow ...)` on `(defpackage ...)` when needed.
- **Slot disambiguation (`clSlotSym`)**: fields named `p` (colliding with `<ctor>-p`) or matching CL constants/locked symbols (`t`, `nil`, `pi`, ...) are suffixed with `-slot`.
- **Sum type vs constructor (`symtab`)**: multi-constructor ADTs whose name matches one of their constructors emit `*-type` for the `deftype` union.
- **Kebab & exact wrappers (`clPublicSym`, `clExactSym`)**: public exports normalize `_`/`.` to `-` and can also export the exact lowercase spelling when different and available.
- **Packages**: `--package` names the package for standalone emission. With `--image`, the manifest names the packages for Base, the runtime, and every module; this mode accepts `--arena`, `--report`, and `--debug`, but not `--package`. The emitter analyses all modules in one book and qualifies cross-module symbols when it writes each file. See [Whole image notes](whole-image-notes.md) for ownership, names, and load order.

---

## 8. Compiler Scaling & SBCL Hardening

- **Global policy**: `(declaim (optimize (speed 3) (safety 1) (debug 0)))`; with `--debug`, `(declaim (optimize (speed 1) (safety 3) (debug 2)))` (`POLICY_DEBUG`), see below.
- **Inline and compile policy:** `decide` in `src/pass/inline.ts` weighs the value body by operations, calls, and match branches and field reads, not by Lisp text length. Inline candidates must weigh at most 24 on their own and at most 96 after counting inline callees (`LIMITS`). Loops and definitions referred to from themselves or from a definition printed earlier are not inline candidates. Above 3000 reachable definitions (`HUGE_UNIT_DEFS`), counted per module in an image, single-use helpers are also excluded unless expansion of their caller makes them eligible again.
- **A call in every round (`taken`, `kept`, `takes`):** a def too heavy to be inline everywhere is still expanded in a loop that calls it in every round. A def that is not inline, is no member of a loop of several defs, and weighs at most `LIMITS.round` (120) with its inline callees is a candidate. A loop of its own names a candidate when every path of its value body that ends in a `Jump` calls it: the body of a function value and the second operand of `and`/`or` are not calls of the round, a match counts a call all its jumping arms make, and the test looks through the inline defs the loop calls and through the candidates it names that are no loops. A named loop is named and no more: a call of it may run no round, and its expansion brings its own declaration. A call is followed only to a def given before the caller, so what a def reaches does not depend on the loop that asks (of two `@unsafe` defs that call each other, the one given first is the one the other can expand). The loop's weight with the inline and the named defs put in, each as often as it is called (`full`), is held to the caller limit (1800): a named loop's own names count in it, and they and the outer loop's are counted wherever either is called, since the outer declaration holds inside the inner expansion too; past it the loop names nothing: a round of AES names the S-box, called 16 times, which calls what the loop names 8 times each, and SBCL ran out of an 8 GB heap compiling it. A named def keeps its expansion: `(declaim (inline f))` before its defun, `(declaim (notinline f))` after it, and the loop has `(declare (inline f ...))`. SBCL applies that local declaration inside the expansions of the inline defs the loop calls too, so one declaration expands the whole chain. A def given before a kept def that calls it declares it `notinline` (`lateInlineCallsIn`), as SBCL warns when a function is proclaimed inline after a call of it was compiled. The rule is by call site because a heavy def inline everywhere lands in loops that seldom call it: bend-kit's DFA scan ran 26% slower with the def that learns a state expanded in it. On bend-kit's hash package (16 MB, SBCL 2.6.10, M3 Max): SipHash-1-3 21.9 to 9.8 ms, CRC-32 11.6 to 10.4 ms, CRC-32 of 16 bytes 100,000 times 1.80 to 1.18 ms. On host-app's image: 42 loops name 34 defs (the heaviest `full` is 457), fasl +0.2%. A loop that matches a word of three or more values (`LIMITS.states`) is a machine of that many states, as the tag of a sum passed as its parts is: there each arm that jumps back is a round of its own, and the loop names what each such arm calls every time. On the hub's json `parse.bytes` this takes 7.3 ms to 6.5 ms a call (the scans and three state steps expanded in the driver loop); an 81-module image has five loops that name more, a median time ratio of 1.00 over 29 rows and a fasl 0.02% larger.
- **Large bodies and callers:** `LIMITS` gives an expanded caller limit of 1800, above which the body declares its inline callees not inline. A definition not in a tail-call group gets a locally cheaper compiler policy if its unexpanded body weighs more than 480 or its expanded body exceeds the caller limit.
- **Definition declarations:** `showDef` prints the `ftype` from the `Def`: parameter types use `clTy`. A loop's defun takes numbered slots; a one-arm loop containing a `Jump` declares its parameters whose types are not `t`. The arms of a loop of several defs share the slots, so a slot has no declared type: each arm binds its parameters from the slots, and the read of a slot is wrapped in `the` where `readTy` gives a type. For a plain def, including one converted to a loop by the loop pass, the printer can emit the inline declaim, the large-body policy, `notinline` and `ignorable`. A def lowered directly to a loop from a value-phase loop group gets neither the inline declaim, the large-body policy nor `ignorable`; `notinline` still applies.
- **Field reads:** `readTy` supplies a type for a scalar, list, vector, pair, function, fieldless enum (`(integer 0 K-1)`), or one-constructor record, but not for a string or a struct sum with several constructors. A `Field` read through `car`, `cdr`, `aref`, `svref` or a pair accessor gets a `the` wrapper when `readTy` supplies a type. So does a struct slot read when the slot does not already declare that type. On host-app's image under speed 3: compiler notes 1460 to 257, fasl +0.15%, bench median 1.00 (0.90 to 1.08).
- **Text readers:** `inlineCallsIn` scans the printed body for earlier inline callees to declare `notinline`; `identSet` scans a non-loop body for unused parameters to declare `ignorable`. With `BEND_EMIT_IR_CHECK` set, the emitter parses a node's printed text and compares it with its form. During lowering, `hold` compares printed values to share eligible bindings. The bench scripts score-defs.ts and score-static.ts read the emitted files.
- **Debug builds (`--debug`, `DEBUG`, `hugeDecl`, `debugRuntimeCheck`)**: only the policy lines differ from a normal build (`test/debug.test.ts` checks every fixture), so a failure is reproduced in the code that failed. `debug 2` keeps a frame for every full call (with `debug 0` SBCL merges tail calls, and the def a public entry tail-calls is gone from the backtrace) and its arguments; `safety 3` checks every declared type at run time, so an emitter's wrong declaration signals instead of being trusted. SBCL performs the inlining: a def the emitter declaims inline has no frame of its own. In an image the same `--debug` sets the policy in `runtime.lisp` and in every Base and module file. The runtime defines `*debug-runtime*`; a debug module header sets its own `POLICY_DEBUG` and checks that marker at compile and load time.
- **Backtrace translation (`src/backtrace.ts`)**: reads the `<stem>.map.json` files described under Compilation Phases and appends `[bend: <def> <file>:<line>[, <variant>]]` after each emitted name in a text; `emittedFrames` keeps the error's lines and the frames whose function (the frame's head: a name, or a `(LAMBDA … :IN …)` / `(FLET … :IN …)` form) belongs to a mapped package. The image holds nothing of Bend's: the map is the only source.

---

## 9. Verification & Benchmarks

### Conformance & Microbenchmarks

- [`test/conformance.ts`](../test/conformance.ts) fuzz-checks emitted CL against Bend's own evaluator on identical seeded random inputs.

### Real Cores

Measured with bend 2.0.40, SBCL 2.6.10 and Bun 1.4.5 on an Apple M3 Max.

- **Corpus:** 78 cores: the 73 `core.bend` files of host-app's packages, bend-csv's, and the four of a schema-migration experiment. Each is emitted alone, as a whole program.
- **Conformance** (`bun test/conformance.ts <core> --no-record`, the default cases and seed, 100 s for a core): 37,663 cases give the same output in bend and in SBCL.
  - 70 cores are equal on every case.
  - 7 cores are equal on every case bend ran; on 2 to 29 cases of each, bend's own run overflows its stack.
  - 1 core (host-app’s turn cover) is not finished by bend in 100 s.
- **Throughput** (ms, the median of 3 runs; the native lane is the wall time of the process, the other two the time inside `main`; the three lanes give the same digest):

| workload | size | bend native | bend JavaScript | emitted Lisp |
| :--- | ---: | ---: | ---: | ---: |
| ledger (steps) | 1,000,000 | 270 | 182 | 114 |
| ledger (steps) | 10,000,000 | 2,730 | 1,739 | 1,028 |
| `plan` (rows) | 1,000 | 560 | 872 | 2 |
| `plan` (rows) | 3,000 | 18,290 | 28,891 | 20 |
| CSV build (77-byte blocks) | 13,000 (1 MB) | 10 | 2 | 0 |
| `csv` (77-byte blocks, built and parsed) | 13,000 (1 MB) | 20 | 84 | 25 |
| `csv` (77-byte blocks, built and parsed) | 130,000 (10 MB) | 190 | 649 | 267 |

### BendHub's Pure Packages

[`tools/hub/hub-sweep.py`](../tools/hub/hub-sweep.py) fetches every package of the hub that carries no native code, itself or through an import, at its latest version, emits it, and compiles and loads the Lisp in SBCL. Nothing is run: the sweep says the output compiles, not that it computes what bend does. A package with an entry file is one unit; one without is emitted file by file, without its laws, proofs, tests, benchmarks and examples.

Run on 2026-11-22 with bend 2.0.40 and SBCL 2.6.10: 147 pure packages of the hub's 234 names, one of them with law files only; 573 units of 146 packages, 146 MB of Lisp, 192,081 defuns. A package counts as its worst unit.

| outcome | packages | units |
| :--- | ---: | ---: |
| compiled and loaded, no warning | 136 | 548 |
| style warnings only | 1 | 1 |
| the emitter does not take the core, and says why | 3 | 3 |
| bend itself rejects the source | 6 | 21 |

- **Style warning:** `bend-ml-bpe-tokenizer`: a `Unit{}` in a branch that cannot be reached, against the pair the def declares.
- **Not taken:** `bend-ml-tensor-gpu` and `bendtorch-gpu` (an `@unsafe` def uses an array twice), `bend-visgraph` (a live call into `Array.atomic.add`).
- **Rejected by bend 2.0.40:** `bend-anthropic-sdk`, `bend-openai-sdk`, `minebender-game` (a constructor declared twice), `bend-datetime`, `bend-encoding` (a name with a numeric part), `bend-lawful-stdlib` (a proof that does not check). The other files of the first five compile clean.
- **What it found on the way:** two values of different types that print the same (`False{}`, `Nil{}`) bound to one variable, which the emitter's own validator refused in 8 files; and a loop that named every def its rounds reach, whose expansion SBCL could not compile in 8 GB (AES). Both are fixed and have a test.
