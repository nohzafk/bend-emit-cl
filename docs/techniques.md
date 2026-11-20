# `bend-emit-cl` Technical Reference

`bend-emit-cl` compiles pure Bend 2 cores into Common Lisp packages with type declarations. It reads checked Bend ASTs directly from [`vendor/bend/bend2/bend.ts`](../vendor/bend/bend2/bend.ts) and emits a Lisp file with an embedded runtime by default. A core can also use a separately emitted runtime or call definitions from other emitted packages.

---

## 1. Architecture: Compiling Checked `HTerm` ASTs Directly

Rather than maintaining a parallel Bend parser or translating emitted JavaScript back into semantic Lisp, [`src/emit-cl.ts`](../src/emit-cl.ts) runs Bend 2's own loader and checker (`Bend.book_load` and `Bend.book_valid`) and walks the checked `Book` (`HTerm` AST) directly.

This gives the Lisp backend three properties by construction:
1. **Erasure comes from the type checker**: dependent types, proofs, and `Quant = None` (`0`-use) parameters are stripped cleanly (`dom_live`, `fun_live`, `let_live`) without guessing arities or hardcoding `Base` signatures.
2. **Exact type context at every AST node**: lowering uses the checked term types (`ty_adt`, `ty_erased_wnf`), allowing unboxed primitives (`Nat`, `U32`, `F32`, `Bool`) and native containers (`List`, `String`, `Sigma`, `Array`) to lower directly.
3. **Zero JavaScript lowering artifacts**: there are no JavaScript trampolines, `>>> 0` coercions, or UTF-16 code-unit string slicing idioms to undo.

---

## 2. Compilation Phases (`emitCl`)

`emitCl(corePath, outDir, pkgOverride?)` executes a deterministic multi-pass compilation:

1. **Load & typecheck (`Bend.book_load`, `Bend.book_valid`)**: loads the `.bend` module, transitive local imports, and `Base` (`BEND_LIB`), validating all definitions with `0` skipped errors.
2. **Pure-core admission checks**:
   - A nonzero hole count in the checked book aborts compilation, even if the hole is not reachable.
   - Live calls to FFI/foreign functions (`def_foreign`, `tld.i !== undefined`) abort compilation.
   - Live calls to `law` obligations (`t.$ === "Law"`) abort explicitly (`bend-emit-cl: a live call into the law ...`).
3. **Pure entrypoint filtering & tree-shaking (`file_book`)**:
   - Public exports exclude top-level `IO` functions (`isIOType`).
   - Standalone emission starts reachability at the root module’s public entrypoints. With `--iface`, `file_book` starts at all selected entrypoints, and calls into imports that have their own packages stay external. Constructors of public ADTs in the root module are also kept.
4. **Prepare value-phase bodies**: lower the reachable definitions from checked Bend terms, and run the record rebuild pass once per body. Compute the initial strictness and thunk facts on those bodies.
5. **Specialize calls**: run the product pass and then the cursor pass, which can specialize both ordinary definitions and product twins. Settle the thunk facts again on the changed bodies and twins, keeping the chosen lazy parameter masks fixed. Decide inline declarations by the weight of these value-phase bodies.
6. **Lower and print definitions**: lower the bodies to machine IR and print the typed internal functions and their declarations. Check the unit in the machine phase.
7. **Form loops on machine IR**: try to turn eligible self-calls into loops. The loop pass reads each candidate's printed defun header and declarations and replaces its body with the printed loop. Check the resulting IR again.
8. **Rewrite Lisp text**: run cell reuse, the reverse string builder, loop register type declarations, and typed force reads, in that order.
9. **Package assembly**:
   - Emits `(defpackage ...)` with `(:shadow ...)` if required, `(in-package ...)`, the runtime unless a separate runtime package is selected, ADT structs and `deftype` unions, compiled internal functions, and public host-boundary wrappers.
   - Puts `;; bend: <def> <file>:<line>[, <variant>]` on the line before each defun of the compiled functions and public wrappers, and writes the same, keyed by the symbol's name as SBCL prints it, to `<stem>.map.json` beside the `.lisp` (`originResolver`, `originLines`). The def comes from the symbol (`FL.ids`, its specialization suffixes, the public wrappers' names); the checker keeps no position for a def, so the line is that of the def's `def` header in the file its module was loaded from, and a def found there not exactly once stops the emit. The origin comments do not change the Lisp forms.

---

### The two IR phases

- The unit (`Unit`) holds the phase and tables of definitions, constructors, types, and instantiations. A definition (`Def`) can hold a value body and a machine body; a `Node` is a typed expression or control-flow node. These structures are in `src/ir/node.ts`; IR types are in `src/ir/types.ts`.
- In the value phase the body is erased Bend: calls, matches, bindings, constructors, function values, and tail jumps. Specializations can also use multiple values in this phase. The body does not yet say where to delay or force an argument, load a field, or run a loop.
- The machine phase makes those operations explicit. A variable (`Var`) is an object created for one binding, with a unit-unique ID, a type, and a name hint. References hold the object, not its spelling; the printer assigns Lisp names separately.
- `validate` in `src/ir/validate.ts` checks phase restrictions, which variables are bound, call and jump arity, and the number of values produced and consumed. It checks type compatibility at variable reads, calls, constructor fields, and bindings; it does not check Bend linearity. `unitCheck` aborts emission on validation errors; `BEND_EMIT_IR_CHECK=stats` also reports table sizes.
- Set `BEND_EMIT_IR_DUMP` to a file path to append S-expression records with the definition name, parameter modes, and both bodies. The dump is written during lowering in `src/lower/dup-check.ts` using `src/ir/dump.ts`. It can also contain the input value body before the value passes, and does not show the loop pass's later rewrites.

---

## 3. Data Representations & Host Boundary

| Bend Type | Internal Lisp Type / Form | Runtime Semantics & Boundary Guarantees |
| :--- | :--- | :--- |
| `Nat` | `(unsigned-byte 48)` (`bend-nat`) | Unboxed 48-bit fixnum arithmetic capped at `2^48 - 1` (`281,474,976,710,655`). `nat-chk` signals `"bend: a Nat past the largest immediate 2^48-1"` instead of silent wrap or bignum allocation. Host inputs validate `0 .. 2^53` via `nat-in`. |
| `U32` | `(unsigned-byte 32)` (`bend-u32`) | Modulo `2^32` via `(logand #xffffffff ...)`. Total operations match Bend/JS: div-by-0 returns `0`, mod-by-0 returns dividend, shift `>= 32` returns `0`. |
| `F32` | unboxed `single-float` | Inputs coerce via `f32-round`. Operations give IEEE 754's answers with its traps off, as bend does (NaN, ±inf; see F32 Traps below). `sqrt`, `log`/`log2`/`log10`, `asin`, `acos`, `pow` and `mod` go through `f32-sqrt` … `f32-mod`, which give a NaN where CL would give a complex number or signal, and `mod` is exact as C's `fmod` (`-0` kept, `x mod inf = x`); `log2`/`log10` compute in double, as C does. Division goes through `f32-div`, whose divisor passes through its word (`get-lisp-obj-address`, `%make-lisp-obj`): SBCL derives `(/ x x)` as exactly 1 when it knows `x`'s bounds, so `0.0/0.0` written as literals, or one `Bool.pick` of literals divided by itself, would give 1.0; and it folds a division of constants at compile time, where a zero divisor signals a style warning. The divisor's move costs about 3 ns on a chain of dependent divisions. Under `#+sbcl`, `f32-bits`/`f32-from-bits` use `sb-kernel` single-float bit conversions, `f32-read-raw` uses `sb-int:with-float-traps-masked (:overflow :underflow :inexact)`, `f32-eq`…`f32-ge` and `F32.to_u32` test each operand with `sb-ext:float-nan-p` before comparing (a NaN on either side: `is_ne` true, the other five false, `to_u32` 0, as bend answers; SBCL's `<`-family signals on any NaN and `=`/`/=` on a signalling one), and `f32-show` searches shortest `0..8`-digit round-trips (`"nan"`, `"inf"`, `"-inf"`, `"-0"`, `"0"`, scientific notation for `ex >= 21` or `ex <= -7`). |
| `Char` | `bend-u32` (Unicode code point) | `bchar` clamps surrogates (`#xd800..#xdfff`) and out-of-range code points to `#xfffd`: a Lisp character must be a Unicode scalar. A known divergence from bend, which keeps any U32 in a Char and prints a non-scalar as `\u{hex}`; the conformance fixtures build Chars only from scalars, and `test/emit-cl.test.ts` (build) checks the clamp. |
| `Bool` | `boolean` (`nil` / `t`) | Compiles directly to Lisp truthiness (`False` -> `nil`, `True` -> `t`). |
| `List<T>` | `list` (`cons` / `nil`) | Native proper Lisp lists with zero wrapper overhead. |
| `String` | `bend-string-val` | Flat `(simple-array character (*))`, `bstr-slice` cursor, or `bstr-cat` binary rope; flattened via `bstr->string` at public return boundaries. |
| `Sigma<A, B>` | `tuple` struct | Immutable `(:read-only t)` struct (`make-tuple`, `tuple-fst`, `tuple-snd`). |
| `Cmp` | `bend-cmp` | Pre-allocated singletons `+lt+`, `+eq+`, `+gt+`. |
| `Word` | `bend-word` (`wnil` / `wcon`) | Immutable structs for balanced bit-word literals. |
| `Array<T>` | `simple-vector` | Power-of-two node vectors (`array-new`, `array-node`, `array-set`, `array-get`, `array-swap`) using power-of-two index masking. A known divergence from bend, which shares an array's subtrees: `Array.new(T, d, x)` is 2^d slots here, so `array-new` signals `bend: Array.new of depth D …` before allocating when 2^D slots reach `array-total-size-limit` or their words exceed `(sb-ext:dynamic-space-size)`; below that, heap exhaustion from memory in use is still possible. `test/array-limits.test.ts` checks the error. |
| User `Data` | `defstruct` + `deftype` | Non-empty constructors with fields become immutable `(:read-only t)` `defstruct`s with typed slots and valid default initializers (`clSlotDefault` / `hasValidInit`). Nullary constructors share one load-time `defparameter` `+ctor+` singleton. Sum ADTs emit a `(deftype <name> () '(or ...))`. |

### Public Wrapper Conversions (`host_in` / `host_out`)

Internal functions assume native Bend representations (`bend-str` slices/ropes, coerced `single-float`, validated fixnum `Nat`). Public wrappers normalize boundaries once on entry and exit:
- `host_in`: applies `nat-in` to `Nat`, `f32-round` to `F32`, and `str-in` to `String`.
- `host_out`: applies `bstr->string` to returned `String` values, ensuring flat `(simple-array character (*))` strings leave the package boundary even when internal computation produced a slice or rope.

### F32 Traps (`ieee-floats`, `f32Work`)

- **What:** SBCL starts with the `:overflow`, `:invalid` and `:divide-by-zero` float traps on, so `0/0`, `inf - inf`, `1/0` and an overflowing `+`/`*` signal where bend gives NaN or inf. A public function that can reach F32 work runs its body (including `host_in` and any arena dispatch) under the runtime macro `ieee-floats`, which is `sb-int:with-float-traps-masked` of those three: one switch of the float modes per public call, none per operation.
- **When:** `f32Work` takes the defs that do an F32 primitive (`CL_OPERATIONS` `f32_*`) and every def that reaches one through a call or a function value, as a least fixpoint over the call graph. A call into another package (`--iface`, Base with `--base`) reads the callee's `f32` flag from its interface; an interface without the flag counts as F32 work. A public function that takes an F32 from the host is wrapped too: `f32-round` of a double past the largest F32 overflows. Every other public function gets no wrapper.
- **Coverage:** the public wrapper passes host values, not thunks; a function-typed result becomes further public parameters when arity hoisting exposes its lambdas, `arena-call` runs on the same thread, and Base and other packages' functions run inside the importer's entry. A closure inside a result (a `List` of functions) runs when the host calls it, outside the mask: there F32 arithmetic still signals. For that reason `f32-eq`…`f32-ge` and `F32.to_u32` keep their own NaN tests (about 28% on a loop that only compares); under the mask the plain comparisons give the same answers, signalling NaNs included.
- **Cost:** about 38 ns per wrapped call on an Apple M-series SBCL 2.6.10 (40 ns against 2 ns for a public `F32.add`), most of it the two writes of FPCR, which the CPU serializes.

### Arena Calls (`--arena`)

With `--arena`, the wrapper of an eligible public function runs the internal call in an SBCL arena (`sb-vm:new-arena`): memory the collector does not manage, emptied after the call. The internal call allocates in the arena; argument conversion and the copy out of the arena run outside it.
- **Eligible:** `arenaBar` accepts the scalar types in `ARENA_SCALARS`, strings, words, and types whose live fields are eligible. It checks list elements and array result elements recursively. An input array can only hold scalars: an in-place update to an input array of pointers could store an arena pointer in a heap object. Functions and types the emitter cannot see through keep the wrapper on the heap. The CLI prints which functions stay on the heap and why.
- **Result:** `arena-out` copies every part of the result that lies in the arena to the heap; a non-string part on the heap, such as a record argument handed back, stays as it is. When copying visits a string slice or rope it flattens it; a flat string already on the heap is returned unchanged. A part reached twice is copied once and shared, as it was in the arena (a table from each arena object to its copy); copying it per reference would grow a result that reuses a value exponentially. A delayed value or a function in a result is an error.
- **Arenas:** a pool, shared by threads. A call takes one, and gives it back emptied. A call that does not return sets its arena aside unemptied, because a condition signalled in it lies in it, and so does whatever a `handler-bind` handler or the debugger allocates while the call signals: they run inside the call. `arena-reclaim` frees those arenas; the host calls it once it holds no such condition and nothing a handler made, or makes those under `sb-vm:without-arena`.
- **Nesting:** a public function, or `arena-call`, called while an arena is current runs in that arena.
- **Checking:** with `*arena-check*` true, each call collects the heap and fails if a heap object still points into its arena, before the arena is emptied. Slow; for small tests: a full collection and heap search on every call makes a whole harness miss its timing checks, and the host-app harness hangs with it on. (`sb-vm:c-find-heap->arena` sees nothing in an arena once it is rewound.)
- **Limits:** `*arena-size*` (64 MB, kept), `*arena-growth*` (256 MB per extension, freed after the call), `*arena-extensions*` (255). On ARM64 SBCL a call that needs more than the limit ends the process. `*use-arena*` nil runs every function on the heap.
- **Runtime:** the arena code is in the runtime only where SBCL has arenas (feature `:bend-arena`); elsewhere `arena-call` is a plain call. `bstr-flatten` caches a flat string into a heap rope on the heap, never in the arena.

### Filling In a Record Instead of Making One (`reuseCl`)

A value of a record declared `is Type` (one constructor, no type parameters) is never copied: Bend is affine, and a `Data` value cannot hold one. So a function that takes such a parameter apart holds the only reference to its cell once the fields are read, and can fill that cell in instead of making a new record.

- **The rule it relies on:** no emitted def uses a non-`Data` value more than once. Bend checks this for every def but an `@unsafe` one, whose `+` binders form at any kind; the emitter checks those itself (`dup_check`) and stops with `@unsafe def f uses x (T) more than once: duplicating a non-Data value is not supported`. A use is an occurrence, a match on the variable, or, in an arm, the variable rebuilt from the fields the arm bound (how Bend's parser writes a later mention of a matched variable). Uses add along a path and take the larger across the arms of a match and of `Bool.pick`; a use inside a lambda counts once, since the closure is linear itself and using it twice is caught on its own variable. `Data` is what `ty_data` says or what Bend's kinding checks at `Kind(&2)` (a type parameter declared `Data`). A def of Base that breaks the rule (`Array.fork`) is emitted as a function that signals, so `--base` still builds. The check is what makes the pass safe across packages: with `--iface` a module's functions fill in cells whatever their importer does.

- **Consumers:** a function with a parameter `p` of such a type, whose every use is an init form `(S-slot p)` of the `let*` its body starts with, or an end of the body (`p` itself, as the rebuild pass leaves a record made from `p`'s own slots). Where the body ends in `(make-S ..)`, the arguments are computed and then stored into `p`'s slots with `setf`; a slot whose argument is the variable read from that slot is not stored again, and its read goes.
- **Makers and twins:** a function returning `S` (not a loop), some end of which makes an `S` or calls another maker, as it was emitted. Where a consumer ends in a call of a maker `f`, it calls `f$r` with `p` as the first argument; the twin, built from `f` as emitted, fills in that cell wherever `f` would make a record. An end that makes no record is left as it is, and the cell is dropped.
- **Two values, two cells:** Machine lowering’s `hold` binds a form once when the same text is already bound in the scope, which makes two values one Lisp object. It does so only for a Data value (by the kind of the term's type: an annotation, a literal, a constructor, a full call of a def), a variable or a forced variable. Two `mk(k)` records or two `Array.new` arrays stay two objects, since either may be updated in place.
- A type's ftypes name the type (its own `deftype` when the constructor has another name); both names lead to the constructor's struct.
- **Ends** are found through `let`, `let*`, `progn`, `if`, `cond` and `the`. The reuse fixture includes `(setf (c-buf $cell) $u0 (c-n $cell) $u1 (c-w $cell) 0)`.
- Cell reuse is off with `--arena` or if any reachable definition is `@unsafe`. A reused type's slots are emitted without `:read-only`. A record passed in by the host is filled in, as an `Array` passed to `Array.set` is: the host must not use a value after passing it in.
- **Off:** with `--arena` (a heap cell must not come to point into an arena), when an emitted def is `@unsafe` (it may use a Type value twice), and for types from another package (`--iface`, Base).
- **Report:** `--report reuse` prints a line per parameter of a reused type that its def reads a field of, where the def returns a record of that type it builds (makes one, or calls a def that returns one): the cell filled in, or the check that stopped the pass there. A type from another package is no candidate: the pass does not know it as a reused type.
- **Effect:** the hub's json writer `W` made a new record per byte written: json allocates 289 -> 148 MB per 1 MB round trip, mean time 81 -> 71 ms (best 50 -> 47 ms). csv and markdown have no such type and emit the same code.

### Products Kept in Their Parts

The product pass in `src/pass/products.ts` works on pairs and on one-constructor Data records represented by structs. It follows constructor results and pair-producing primitives through return paths and calls to find how deeply a result is made of product parts. It follows uses through matches, calls and self-jumps to find how deeply a parameter is only read in parts. The result analysis grows from no parts; the parameter analysis starts with the parts allowed by the type and drops those that have a use it cannot split.

- A call can request a twin that takes fields instead of a product, returns fields as multiple values, or both. The signature and twin machinery is in `src/pass/sig.ts` and `src/pass/twin.ts`. The regular definition remains for callers that need the boxed signature. Product normalization in `src/pass/normal.ts` lets a producer and consumer meet across local bindings.
- A value read whole cannot be treated as only read in parts. The pass creates at most eight twins per definition (`VARIANTS`). A loop parameter that can hold a thunk also needs a safe argument at each jump: splitting must not evaluate an argument the loop would leave delayed. Non-Data records do not qualify as record products.
- In the pairs fixture a producer returns two values and the consumer takes them as separate arguments:

```lisp
(multiple-value-bind (_t_0 _t_1) ($min_max$mv _a_0 _b_0) ($spread_of$s0 _t_0 _t_1))
```

---

## 4. Control Flow, Tail Loops, Lambdas, and Scope Hygiene

### Arity Hoisting (`fun_of`, `def_raise`)

Bend definitions frequently bind leading arguments inside nested `match` expressions or return curried lambdas (`f(k: Nat) -> Nat -> Nat: (x) => ...`). `def_raise` counts lambdas exposed under outer `Lam`/`Mat` wrappers up to the checked telescope arity so those functions compile as flat multi-argument Lisp `defun`s instead of allocating intermediate closures per call. Higher-order closure values compile to `lambda` / `funcall`.

### Machine Lowering and Tail-Call State Machines

`src/lower/to-values.ts` makes the value bodies. `bodyMachine` in `src/lower/to-machine.ts` lowers those bodies with their settled parameter modes. It chooses value, pass-through, force and thunk operations, turns pattern fields into reads where used, and builds the loop arms for tail jumps. `src/codegen/print.ts` prints the machine bodies; `src/lower/dup-check.ts` adds the per-definition declarations.

`loop_of` identifies strongly connected groups under tail calls. A plain loop is a `cl:prog` with a `:loop` label. A jump updates registers simultaneously with `cl:psetq` and goes back to the label. A mutual loop also sets `$pc` to choose the next arm. The loops fixture includes:

```lisp
(cl:progn (cl:psetq $0 0 $pc 1) (cl:go :loop))
```

### A Record Rebuilt From Its Own Fields (`src/pass/rebuild.ts`)

Base's `Bytes.concat.total` takes each `Bytes` apart and passes `Bytes{l, buf}` on: a `Make` of `Bytes` whose arguments are the variables the arm of the `Match` bound to the two fields. That is a copy of the matched value.

- **When:** a `Make` of a constructor `X` where argument `i` is a variable that names field `i` of one matched variable `v`, in the arm for `X` of the `Match` on `v`. A name for a field is the variable the pattern binds, or a `Let` of one. The constructors are the emitted structs with fields (no native type, word or runtime struct). A sum type's constructors are separate, so `SA{x, y}` taken apart and made into `SB{x, y}` is a new record.
- **Why it is the record:** the pass is on the value phase of the IR, where a variable is bound once and holds one value, and the arm is entered only when `v` is an `X`; so the fact holds wherever the names are in scope, in a function value too. A Data record is never written into, so the copy and `v` are one value however often they are used.
- **A record that is not Data** may be written into by whoever holds it (`reuseCl`, which runs later), and Bend lets a def make one from copyable fields as often as it likes: `r.both(r.inc(R{n, w}), R{n, w})` is two records, and `r.inc` filling in the first must not show in the second. So for such a type `v` stands for at most one make on any path through the def (the arms of a `Match` are different paths; anything else counts as one path), and for none in a function value, which may run again. A make `v` stands for whose argument is a record another variable stood for counts for both. With one make, `v` has no other holder: the `Match` was its one use.
- **What:** the `Make` becomes `v`. The arguments are replaced first, so a record in a record, both made again as they were (`Cursor{Bytes{len, buf}, pos, start, end}`), is the outer one. A field's name that only the replaced makes read is marked unread, and the machine lowering reads no field for it; a `Match` on a field, of a type with one constructor, whose arm then reads nothing it binds is replaced by its arm. The pass runs once on each def, before the lazy parameters are found: an argument that was a rebuilt record is a variable, which is passed on as it is where a make would be a thunk, and the value body weighs less where the inlining limits measure it. A hole of the Heap Frames Pass that rebuilt the record reads `v`: a frame pushes one value, and the unwind makes no record.
- **Reuse:** a parameter whose record a branch now hands back whole is still a consumer for `reuseCl`: an end that is the parameter itself is the end that would have filled it in with its own slots, so the other ends still fill it in.
- **Where:** csv 3 makes (`Bytes.concat.total`, `csv.enc_only`, `csv.parse`), json 4, markdown 10, the regex core 16, host-app's 81 modules 128, Base 95.
- **Result:** csv's big input conses 120 MB instead of 142 MB, 456k fewer `BYTES` (1,259,939 -> 803,960) and one cons per element less in `concat.total`'s frames; json and markdown allocate within 1 MB of what they did.
- **Report:** `--report rebuild` prints a line per make whose every argument names a field of a record of the same constructor: the record it is, or why not (fields out of order, or from more than one record; a record that is not Data made more than once on a path, or in a function value). A matched value the source gave no name is named as the field it is (`field bytes of c`). A make from another constructor's fields gets no line.

### The Machine Loop Pass

`src/pass/loops.ts` follows the ends of a definition through lets, match arms and the branches of a conditional. It looks for calls to the definition itself, first trying a buffer loop (see Forward String Loops), then trying plain jumps and heap frames. It leaves a multi-definition loop as it is. It also declines to splice a rewritten body if the Lisp text does not have a single recognizable defun and a supported parameter list and body.

- A call at an end becomes a plain jump. If the call is inside work that always evaluates it, a jump can save that work in a heap frame. The frame holds the values of the free variables the continuation needs from this round. The loop evaluates the next round, then applies the saved continuations in reverse order. A call under a conditional operand that need not run, a thunk, or a function value is not moved by this rule. Calls the pass cannot move remain calls on the control stack.
- `src/codegen/print-frames.ts` prints the frame stack and unwind. A frame can save no values, a single value, or multiple values; where there is more than one continuation shape the unwind dispatches by site. A result already represented as multiple values can stay in separate registers. The frames fixture includes a push of one saved variable before a jump:

```lisp
(cl:progn (cl:push _x_0 $k) (cl:psetq $0 _t_0) (cl:go :loop))
```

- **Where:** csv's `Bytes.concat.total`, 23 sites in markdown (17 of them carry a pair), 31 in the regex core, 58 in host-app's shared image.
- **Result:** csv's big input conses 142 MB instead of 165 MB: the closure (32 bytes) and the `(tuple cons fixnum)` (32 bytes) per element are gone, one cons (16 bytes) is added for the second value the hole reads. The Rebuild Pass, which runs first, gives the hole the `Bytes` itself, not its two fields: one value a frame, 120 MB.

### Pattern Matching & Scope Hygiene

- **Constructor & literal dispatch (`mat_rows`, `mat_lits`, `mat_ctrs`)**: nullary constructors compare via `eq` against `+ctor+`; boxed structs check `<ctor>-p`; `Nat` successor patterns subtract constants (`nat_peel`); literal ranges and values dispatch via `cl_lits_cond`; empty types (`Efq`) emit unreachable branches.
- **Literal rows that leave (`lits_spare`)**: Bend checks a matched word a bit at a time, so `mat_lits` gives, beside the row of each literal, a row with the default arm at each place the bits stop short of a literal: `(= (logand w 255) 128)` after `(= w 128)`. Such a row leaves when its arm is the last row's and no later row that stays takes a word it takes: those words then reach the last row. What is left tests each literal once, `(= w k)`, and holds the default arm once. SBCL compiles a chain of `(= w k)` over literals that lie close together into one table lookup, and a masked test in the chain keeps it a chain: one of the hash package's 256-literal CRC tables read 16M times takes 46 ms against 630 ms, and its `crc32` of 16 MB 36.59 ms against 1044.76 ms. Literals far apart stay a chain, shorter by the masked tests. The spare-row rule preserves rows with field bindings and does not run on a `Nat` match or one whose default arm binds a field.
- **A literal match as a vector (`lits_table`)**: when a non-loop `U32` match has at least eight remaining nondefault rows (`LITS_TABLE_MIN`), all full-width literals with constant arms and no bound fields, and the default binds no fields, the match can become a table read, as in `(if (< _i_0 8) (aref **lits-d48385c4b619604e** _i_0) 99)` from the lits fixture. A literal that is missing reads the default arm, when that arm is a constant too and at least half of 0 to n-1 is there; with none missing the default arm may be any form. The vector is a `sb-ext:defglobal` under `; ---- Tables ----`, a `(simple-array (unsigned-byte 8|16|32) (n))` by its largest value, declared so, and named by a hash of its contents: `defglobal` sets a name once in an image, so a core emitted again and loaded over itself never gives other contents a name it already holds, and two matches with the same arms share one vector. The gain is the def's size, not the read: a def that is one `aref` is inline like any small def, where a def holding a `cond` of n arms is a full call compiled at `speed 1`, and the same `cond` inline in its eight callers ran SBCL out of a 4 GB heap. The hash package's `crc32` of 16 MB, eight table reads per 8 bytes, takes 11.31 ms against 36.59 ms, and of 16 bytes 100,000 times 1.87 ms against 4.65 ms. A match that fails these tests stays a conditional dispatch.
- **Unused binding suppression (`ignorableBinds`, `rest_use`)**: unused variables bound in `match` arms or proof-carrying telescopes are suppressed or annotated with `(declare (ignorable ...))` so SBCL emits zero unused-variable style warnings.
- **Short-circuiting `Bool.and` / `Bool.or`**: compiled directly to Lisp `(and ...)` / `(or ...)` lexical special forms.

---

## 5. Call-by-Need Strictness & Lazy Thunks

Unconditional call-by-value breaks pure Bend programs when an unforced branch would diverge or blow up, while thunking every argument destroys inner-loop performance and builds deep thunk chains.

1. **Prove always read.** `settle` in `src/pass/strict.ts` computes which parameters are strict: a parameter is strict if evaluating its value body always reads that parameter. A match reads its scrutinee and takes one arm, a lambda does not evaluate its body, and a call always evaluates its strict arguments. Arguments to lazy parameters do not count as reads for this proof, even if a particular caller evaluates one eagerly. The operation rules come from `src/pass/strict-ops.ts` and the printer's operation forms.
2. **Classify each lazy argument.** `argKind` passes through a variable, passes a constant directly, evaluates cheap work now, or delays other work. Cheap means the argument is proven to terminate without error in at most 64 steps (`CHEAP_MAX`), without reading a variable that may hold a thunk. A self-jump argument that computes a new value from its own possibly thunked register is computed in that round rather than building nested delayed computations across rounds.
3. **Track which parameters can hold thunks.** The analysis follows argument kinds through calls and jumps. A lazy parameter can have value mode when no call passes a thunk and the ABI is not open to callers from another unit. After products and cursors change the call graph, the second analysis fixes the lazy masks and computes the thunk facts for the changed bodies and twins.
4. **Lower with the same rules.** Machine lowering asks for the argument kind again using the settled facts. It prints a delayed computation as a `make-bthunk` call and the read of a possibly thunked parameter with `bforce`; `bpass` passes a possibly delayed value onward and `beager` passes a computed value. Strict and thunk-free parameters can be read directly. Forcing an unforced thunk runs its function and stores the result for later forces.

**Benchmark results:** In the hub’s csv, json and markdown packages, unselected-branch arguments accounted for 33–87% of all thunks. For a byte loop over Bytes: the hub's json package allocates 44% less and runs 45% faster, csv 38% less and 28% faster. The hub's csv package ran 47% faster and allocated 55% less (json 3%, markdown none: its cost is strings); the regex core 10–35%.

---

## 6. Lazy Strings, Rope Concatenation, and Cursors

### Runtime String Representation (`bend-str`)

1. **Flat `(simple-array character (*))`**: canonical representation at host boundaries.
2. **`bstr-slice` (`base`, `start`, `len`)**: O(1) slice cursors for non-copying string tails and substring views.
3. **`+ascii-strings+`**: pre-allocated 128-entry cache of 1-char strings for ASCII code points `0..127`.
4. **`bstr-store` copy-on-escape**: a slice stored in a constructor field or a list is copied into a right-sized array when it is under a quarter of its source, so a stored slice keeps alive at most four times its own length. A longer slice is stored as it is: a parser that keeps the rest of its input in a field would otherwise copy that rest at every step (markdown's 300 KB document copied 0.9 GB this way). A `String` inside a returned structure can therefore be a flat string, a slice or a rope; read it with `bstr->string`.
5. **`bstr-cat` binary ropes (`+bstr-link-min+ = 64`)**:
   - Concatenations below `+bstr-link-min+` copy into a flat simple string immediately.
   - Larger concatenations create an O(1) `bstr-cat` rope node; `bstr-flatten` / `bstr->string` materializes a rope into one string without recursion. It fills the string from the back: a node with one side already flat copies that side into place and goes on into the other, so a chain built on either side is walked with no stack at all. Only a node with two unflattened sides pushes one of them, so flattening a chain conses nothing but its string (33 MB of JSON's 148 MB for a cons per node).
6. **Head of a rope**: both sides of a `bstr-cat` are non-empty, so `bstr-head` reads the first character of its leftmost leaf without flattening it. An output built in reverse by prepending, whose head is read at every step, stays linear. `bstr-con` puts an ASCII character before a long string as the shared one-character string from `+ascii-strings+`, not a new one.

### String Builder Loops (`buildCl`)

A self-tail loop that builds a string one character at a time, such as `Bytes.to_string` walking its bytes from the end, sets an accumulator parameter to `(bstr-con c (bstr-store acc))` at every jump. In the rope form each round makes a `bstr-cat` node, 48 bytes per character, and the chain stays alive until it is flattened.

- **When:** every jump of the loop sets the parameter so, and the loop reads its value nowhere else but in its returns (not inside a thunk or lambda there). One loop may have several such parameters. The pass in `src/opt/string-builder.ts` skips mutual loops, frame and buffer loops, and definitions whose text does not fit the single plain-loop shape it reads.
- **What:** the call keeps the characters in a buffer local to it, filled from the back (`bsb-con`, doubling when full). The buffer starts as `""` and gets 16 characters at the first `bsb-con`, so a call that adds no character allocates nothing. The parameter keeps the string the call started with. A return binds `(bsb-done buffer start acc0)` once and reads that: the buffer's characters joined in front of `(bstr-store acc0)`. `bstr-store` is there for the same reason `bstr-con` calls it: a short slice of a large string is copied, so the result never keeps the large string alive. The jump still sets the parameter to itself through `(cl:progn (multiple-value-setq ($3$sb $3$sp) (bsb-con $3$sb $3$sp _h_0)) $3)`, as in the cursor fixture, so each character is computed where it was among the other arguments.
- **Result:** JSON's `to_string` with flattening 15.6 → 1.9 ms and 85 → 13 MB for 1 MB of output.
- **Report:** `--report build` prints a line per parameter of a loop that a call of itself in tail position sets to `(bstr-con c x)`: applied, or the check that stopped it.

### Forward String Loops

A definition whose recursive ends put characters or strings in front of one self-call can write the pieces into a buffer in output order. The machine loop pass recognizes that case before trying frames. A nonrecursive end supplies the remaining string. A self-call bound by a let can be used if it is the suffix at the ends below that binding, with any pieces computed at the let still computed there. A use of the self-call outside the suffix position, or a definition whose loop runs several definitions, rules out the buffer loop.

`src/codegen/print-frames.ts` prints a buffer loop with local buffer and position registers. The helpers in `src/opt/forward-string.ts` append characters or strings, grow the buffer when needed, and finish it with the nonrecursive end. The generated file includes these helpers if it uses a buffer loop and embeds its runtime; the separate runtime file includes them too. The fwd fixture writes a character before updating the loop's arguments:

```lisp
(multiple-value-setq ($fb $fp) (bfwd-con $fb $fp (the bend-u32 (if (= _v_0 0) 63 _v_0))))
```

- **Where:** markdown's `clean`, `cnl`, `esc`, `href`, `lower_s`, `r.inl`, `p.inl`, and Base's `String.take`, `String.repeat`, `String.join.go`, `String.concat`, `String.from_list`, `String.to_upper`, `String.to_lower`.
- **Result:** markdown runs in the control stack SBCL itself needs to start (192 KB; 12 MB before) and its 300 KB input in 75 ms instead of 88 ms best, 471 MB consed instead of 527 MB.

### String Cursors

The value-phase cursor pass in `src/pass/cursor.ts` keeps a string as a flat string, a starting index and an end index. It can specialize a walker that passes its tail back to itself, or a reader that only tests, reads or passes the cursor in supported ways. It excludes parameters that may hold thunks and definitions in multi-definition loops. It makes at most eight cursor twins per definition (`CUR_TWINS`). A reader whose uses require a boxed string cannot stay a reader; a walker can reconstruct the slice at a use that needs it.

- A walker entry takes the string apart once; the twin's loop updates the indices without allocating a slice per character. A reader keeps its ordinary entry and is called in parts where the caller has the cursor. The analysis jointly rules out reader parameters whose uses cannot stay in parts and results that are not a suffix of one cursor (or empty). A suffix result can be returned as an index instead of a string.
- The cursor fixture enters a cursor twin like this:

```lisp
(multiple-value-bind (_s_b_0 _s_i_0 _s_e_0) (bstr-span _s_0) ($lead_go$cur0 _s_b_0 _s_i_0 _s_e_0 _hit_0 (bpass _c_0) _n_0))
```

---

## 7. Common Lisp Symbol & Package Hygiene (`symtab`, `CL_LOCKED_SYMBOLS`)

Common Lisp's reader defaults to case-insensitive symbol interning and SBCL locks the `COMMON-LISP` package:
- **Collision avoidance (`symtab`, `CL_LOCKED_SYMBOLS`, `CL_RUNTIME_SYMBOLS`)**: checks constructor symbols, maker, predicate, nullary singleton and slot accessor names against ANSI CL locked symbols and runtime helpers, disambiguating with module stems, `bend-*`, or numbered suffixes, and declaring `(:shadow ...)` on `(defpackage ...)` when needed.
- **Slot disambiguation (`clSlotSym`)**: fields named `p` (colliding with `<ctor>-p`) or matching CL constants/locked symbols (`t`, `nil`, `pi`, ...) are suffixed with `-slot`.
- **Sum type vs constructor (`symtab`)**: multi-constructor ADTs whose name matches one of their constructors emit `*-type` for the `deftype` union.
- **Kebab & exact wrappers (`clPublicSym`, `clExactSym`)**: public exports normalize `_`/`.` to `-` and can also export the exact lowercase spelling when different and available.
- **Modular linking**: `--package`, `--runtime-package`, `--base-package`, and `--iface <dir>` (one package per module). The interface records the schema version, a SHA-256 fingerprint of the emitter (including runtime text), the vendored checker and `BEND_VERSION`, the runtime and Base package names, and the hashes of its own source and the interfaces it used (by source path). Regular modules also record `--arena`: a callee built without it can reuse a heap cell, which must not point into the caller’s arena. Base has no record eligible for that reuse. `--debug` affects compilation policy, not the calling convention or data layout; the debug core checks the runtime separately. On use, a missing fingerprint, mismatched schema, emitter or options, or changed or missing source or recorded interface is an error. The diagnostic names the module to emit again; nothing is cached.

---

## 8. Compiler Scaling & SBCL Hardening

- **Global policy**: `(declaim (optimize (speed 3) (safety 1) (debug 0)))`; with `--debug`, `(declaim (optimize (speed 1) (safety 3) (debug 2)))` (`POLICY_DEBUG`), see below.
- **Inline and compile policy:** `decide` in `src/pass/inline.ts` weighs the value body by operations, calls, and match branches and field reads, not by Lisp text length. Inline candidates must weigh at most 24 on their own and at most 96 after counting inline callees (`LIMITS`). Loops and definitions referred to from themselves or from a definition printed earlier are not inline candidates. In units above 3000 reachable definitions (`HUGE_UNIT_DEFS`), single-use helpers are also excluded unless expansion of their caller makes them eligible again.
- **Large bodies and callers:** `LIMITS` gives an expanded caller limit of 1800, above which the body declares its inline callees not inline. A definition not in a tail-call group gets a locally cheaper compiler policy if its unexpanded body weighs more than 480 or its expanded body exceeds the caller limit. Compiler policy matters for loop performance: a 10k-character DFA loop ran 2-3x slower under a policy with compilation speed above execution speed.
- **Text passes, in order:** `reuseCl` (`src/opt/reuse.ts`) rewrites eligible record returns into writes to the supplied record; `buildCl` (`src/opt/string-builder.ts`) rewrites eligible prepend accumulators into reverse buffers. `loopTypesCl` and `forceTypesCl` are in `src/opt/forward-string.ts`. The former copies non-universal argument types from the matching `ftype` to local declarations in single-definition loops, but skips shared dispatch registers. The latter wraps `bforce` reads of named parameters in a `the` form when the lowering supplied a specific result type, leaving other force sites untouched.
- **Debug builds (`--debug`, `DEBUG`, `hugeDecl`, `debugRuntimeCheck`)**: only the policy lines differ from a normal build (`test/debug.test.ts` checks every fixture), so a failure is reproduced in the code that failed. `debug 2` keeps a frame for every full call (with `debug 0` SBCL merges tail calls, and the def a public entry tail-calls is gone from the backtrace) and its arguments; `safety 3` checks every declared type at run time, so an emitter's wrong declaration signals instead of being trusted. SBCL performs the inlining: a def the emitter declaims inline has no frame of its own. Cost on the `json` bench core: compile 420 → 485 ms, fasl 382 → 528 KB, `json-doc` 39.5 → 52.5 ms, the same bytes allocated. The runtime file (`--runtime`) takes `--debug` too, and defines `*debug-runtime*`; a debug core that uses a runtime package carries its own `POLICY_DEBUG` line (the runtime's `declaim` is global once its fasl loads, and would otherwise be the core's) and signals at compile and load time when that variable is missing.
- **Backtrace translation (`src/backtrace.ts`)**: reads the `<stem>.map.json` files described under Compilation Phases and appends `[bend: <def> <file>:<line>[, <variant>]]` after each emitted name in a text; `emittedFrames` keeps the error's lines and the frames whose function (the frame's head: a name, or a `(LAMBDA … :IN …)` / `(FLET … :IN …)` form) belongs to a mapped package. The image holds nothing of Bend's: the map is the only source.

---

## 9. Verification & Benchmarks

### Conformance & Microbenchmarks

- [`test/conformance.ts`](../test/conformance.ts) fuzz-checks emitted CL against Bend's own evaluator on identical seeded random inputs.
- On the 77-core pure-Bend benchmark corpus (`bend v2.0.40`, Apple Silicon):
  - **Conformance**: `76 of 77` cores matched identically (`3` edge cases past Bend's `2^48 - 1` `Nat` limit in `turn/cover`).
  - **Throughput (ms, lower is better)**: `ledger` (`10^7` steps): Native `2,740` / JS `1,834` / CL **`1,082`**; `plan` (`3,000` rows): Native `18,220` / JS `29,445` / CL **`20`**; `csv-build` (`1 MB`): Native `10` / JS `2` / CL **`0`**; `csv` (`10 MB`): Native **`230`** / JS `827` / CL `849`.

### Ecosystem Verification (142 Cached BendHub Packages, Bend v2.0.40, SBCL 2.6.8)

| Classification | Count | Notes |
| :--- | ---: | :--- |
| **`SBCL_CLEAN`** (zero errors, zero warnings, zero style warnings) | **128** | Includes multi-module cryptography, HTTP/2, TLS 1.3, YAML, BPE tokenizers, and `bend-osdev-crypto` (`1,037` exports, `3.23 MB` `.lisp`, `4,461 ms` SBCL compile). |
| **`SBCL_STYLE_WARN`** (`compile-file` succeeded with style warnings) | **5** | `bendtorch` (`129`), `bendtorch-fast` (`27`), `bendtorch-gpu` (`27`) — SBCL compile-time constant folding of `NAN` floats; `bend-ml-bpe-tokenizer` (`1`), `bend-ml-llama` (`1`) — `+UNIT+` derived type style warning. |
| **`UPSTREAM_BEND_FAIL`** (`Bend.book_load` / `Bend.book_valid` failed under v2.0.40) | **6** | `bend-encoding`, `bend-datetime`, `bend-anthropic-sdk`, `bend-lawful-stdlib`, `minebender-game`, `stelliferous`. |
| **`UPSTREAM_BEND_TIMEOUT`** (`Bend.book_valid` exceeded 90s phase timeout) | **2** | `bend-osdev-aes`, `bend-osdev-gf`. |
| **`UNSUPPORTED_PRIMITIVE`** (intentional pure-core refusal) | **1** | `bend-visgraph` (`bend-emit-cl: a live call into the law Array.atomic.add`). |
| **`EMIT_CL_FAIL` / `SBCL_ERROR` / `SBCL_WARN`** | **0** | **133 / 133** valid pure Bend packages compiled to native SBCL FASLs. |
