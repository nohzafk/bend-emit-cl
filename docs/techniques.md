# `bend-emit-cl` Technical Reference

`bend-emit-cl` compiles pure Bend 2 cores into standalone, statically typed Common Lisp packages (`.lisp`). It reads checked Bend ASTs directly from [`vendor/bend/bend2/bend.ts`](../vendor/bend/bend2/bend.ts) and emits a single self-contained Lisp file with no external Lisp runtime dependencies.

---

## 1. Architecture: Compiling Checked `HTerm` ASTs Directly

Rather than maintaining a parallel Bend parser or translating emitted JavaScript back into semantic Lisp, [`src/emit-cl.ts`](../src/emit-cl.ts) runs Bend 2's own loader and checker (`Bend.book_load` and `Bend.book_valid`) and walks the checked `Book` (`HTerm` AST) directly.

This gives the Lisp backend three properties by construction:
1. **Erasure comes from the type checker**: dependent types, proofs, and `Quant = None` (`0`-use) parameters are stripped cleanly (`dom_live`, `fun_live`, `let_live`) without guessing arities or hardcoding `Base` signatures.
2. **Exact type context at every AST node**: every constructor, match, lambda, and call carries its reduced `HTerm` type (`ty_adt`, `ty_erased_wnf`), allowing unboxed primitives (`Nat`, `U32`, `F32`, `Bool`) and native containers (`List`, `String`, `Sigma`, `Array`) to lower directly.
3. **Zero JavaScript lowering artifacts**: there are no `$JMP` trampolines, `>>> 0` coercions, or UTF-16 code-unit string slicing idioms to undo.

---

## 2. Compilation Phases (`emitCl`)

`emitCl(corePath, outDir, pkgOverride?)` executes a deterministic multi-pass compilation:

1. **Load & typecheck (`Bend.book_load`, `Bend.book_valid`)**: loads the `.bend` module, transitive local imports, and `Base` (`BEND_LIB`), validating all definitions with `0` skipped errors.
2. **Pure-core admission checks**:
   - Unfilled `TODO` holes (`!done_live`, where `tld.v === null`) abort compilation.
   - Live calls to FFI/foreign functions (`def_foreign`, `tld.i !== undefined`) abort compilation.
   - Live calls to `law` obligations (`t.$ === "Law"`) abort explicitly (`bend-emit-cl: a live call into the law ...`).
3. **Pure entrypoint filtering & tree-shaking (`file_book`)**:
   - Public exports exclude top-level `IO` functions (`isIOType`).
   - From remaining public entrypoints (with `--iface`, excluding imported modules, which are referred to in their own packages), `file_book` closes the reachable call, constructor, and ADT graph (`graph_close`) so unused helpers and data types are omitted.
4. **Fixed-point strictness analysis (`updateLazy`, `sx_strict`)**:
   - Emits initial function bodies, parses them as S-expressions (`sx_parse`), and runs fixed-point strictness inference over all reachable definitions to infer `LAZY` parameter bitmasks.
5. **Typed Lisp code generation**:
   - Re-emits definitions using converged `LAZY` masks (`bthunk`/`bforce`), SCC tail-loop transformation (`loop_of`), `(declaim (ftype ...))`, and inline expansion budgets (`NO_INLINE`).
6. **Forward string loops (`fwdCl`)**:
   - Turns a String function that puts pieces in front of a call to itself into a loop that writes them forward into a buffer (see Forward String Loops below).
7. **Two-pass loop register peeling (`peelCl`)**:
   - Generates `$peel` fast-path variants for slice-walking string loops and rewrites callers and self-loops into direct fixnum index scans; a third pass carries a loop's string as a cursor through the calls it goes to (see Two-Pass Loop Register Peeling below).
8. **Rebuilt records (`rebuildCl`)**:
   - A record made from the fields just read off a record of the same constructor, in order, is that record (see A Record Rebuilt From Its Own Fields below). The Heap Frames, Pair Values, Cell Reuse, string builder and loop type passes run after it.
9. **Package assembly**:
   - Emits `(defpackage ...)` with `(:shadow ...)` if required, `(in-package ...)`, inline `CL_RUNTIME`, immutable ADT structs and `deftype` unions, compiled internal `$def` functions, and public host-boundary wrappers.
   - Puts `;; bend: <def> <file>:<line>[, <variant>]` on the line before each defun of the compiled functions and public wrappers, and writes the same, keyed by the symbol's name as SBCL prints it, to `<stem>.map.json` beside the `.lisp` (`originResolver`, `originLines`). The def comes from the symbol (`FL.ids`, its `$s`/`$mv`/`$r`/`$peel`/`$cur` suffixes, the public wrappers' names); the checker keeps no position for a def, so the line is that of the def's `def` header in the file its module was loaded from, and a def found there not exactly once stops the emit. Only these lines are added: without them the file is what it was.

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

Internal functions (`$fn`) assume native Bend representations (`bend-str` slices/ropes, coerced `single-float`, validated fixnum `Nat`). Public wrappers normalize boundaries once on entry and exit:
- `host_in`: applies `nat-in` to `Nat`, `f32-round` to `F32`, and `str-in` to `String`.
- `host_out`: applies `bstr->string` to returned `String` values, ensuring flat `(simple-array character (*))` strings leave the package boundary even when internal computation produced a slice or rope.

### F32 Traps (`ieee-floats`, `f32Work`)

- **What:** SBCL starts with the `:overflow`, `:invalid` and `:divide-by-zero` float traps on, so `0/0`, `inf - inf`, `1/0` and an overflowing `+`/`*` signal where bend gives NaN or inf. A public function that can reach F32 work runs its body (after `host_in`, around the arena dispatch) under the runtime macro `ieee-floats`, which is `sb-int:with-float-traps-masked` of those three: one switch of the float modes per public call, none per operation.
- **When:** `f32Work` takes the defs that do an F32 primitive (`CL_OPERATIONS` `f32_*`) and every def that reaches one through a call or a function value, as a least fixpoint over the call graph. A call into another package (`--iface`, Base with `--base`) reads the callee's `f32` flag from its interface; an interface without the flag counts as F32 work. A public function that takes an F32 from the host is wrapped too: `f32-round` of a double past the largest F32 overflows. Every other public function gets no wrapper.
- **Coverage:** a thunk never leaves its call (a constructor's argument forces a lazy parameter), a function-typed result is the public function's further parameters, `arena-call` runs on the same thread, and Base and other packages' functions run inside the importer's entry. A closure inside a result (a `List` of functions) runs when the host calls it, outside the mask: there F32 arithmetic still signals. For that reason `f32-eq`…`f32-ge` and `F32.to_u32` keep their own NaN tests (about 28% on a loop that only compares); under the mask the plain comparisons give the same answers, signalling NaNs included.
- **Cost:** about 38 ns per wrapped call on an Apple M-series SBCL 2.6.10 (40 ns against 2 ns for a public `F32.add`), most of it the two writes of FPCR, which the CPU serializes.

### Arena Calls (`--arena`)

With `--arena`, the wrapper of an eligible public function runs the internal call in an SBCL arena (`sb-vm:new-arena`): memory the collector does not manage, emptied after the call. Everything the call allocates goes there, so it costs no collection.
- **Eligible:** every live parameter and the return type are numbers, `Char`, `Bool`, `String`, lists and pairs of those, an `Array` of numbers, or a user type whose fields are all eligible. A function parameter, a type variable, or an `Array` of pointers keeps the function on the heap: an in-place update would store an arena pointer in a heap object. The CLI prints which functions stay on the heap and why.
- **Result:** `arena-out` copies every part of the result that lies in the arena to the heap; a part on the heap, such as an argument handed back, stays as it is. Strings come out flat. A part reached twice is copied once and shared, as it was in the arena (a table from each arena object to its copy); copying it per reference would grow a result that reuses a value exponentially. A delayed value or a function in a result is an error.
- **Arenas:** a pool, shared by threads. A call takes one, and gives it back emptied. A call that does not return sets its arena aside unemptied, because a condition signalled in it lies in it, and so does whatever a `handler-bind` handler or the debugger allocates while the call signals: they run inside the call. `arena-reclaim` frees those arenas; the host calls it once it holds no such condition and nothing a handler made, or makes those under `sb-vm:without-arena`.
- **Nesting:** a public function, or `arena-call`, called while an arena is current runs in that arena.
- **Checking:** with `*arena-check*` true, each call collects the heap and fails if a heap object still points into its arena, before the arena is emptied. Slow; for small tests: a full collection and heap search on every call makes a whole harness miss its timing checks, and the host-app harness hangs with it on (cause not found). (`sb-vm:c-find-heap->arena` sees nothing in an arena once it is rewound.)
- **Limits:** `*arena-size*` (64 MB, kept), `*arena-growth*` (256 MB per extension, freed after the call), `*arena-extensions*` (255). On ARM64 SBCL a call that needs more than the limit ends the process. `*use-arena*` nil runs every function on the heap.
- **Runtime:** the arena code is in the runtime only where SBCL has arenas (feature `:bend-arena`); elsewhere `arena-call` is a plain call. `bstr-flatten` caches a flat string into a heap rope on the heap, never in the arena.

### Filling In a Record Instead of Making One (`reuseCl`)

A value of a record declared `is Type` (one constructor, no type parameters) is never copied: Bend is affine, and a `Data` value cannot hold one. So a function that takes such a parameter apart holds the only reference to its cell once the fields are read, and can fill that cell in instead of making a new record.

- **The rule it relies on:** no emitted def uses a non-`Data` value more than once. Bend checks this for every def but an `@unsafe` one, whose `+` binders form at any kind; the emitter checks those itself (`dup_check`) and stops with `@unsafe def f uses x (T) more than once: duplicating a non-Data value is not supported`. A use is an occurrence, a match on the variable, or, in an arm, the variable rebuilt from the fields the arm bound (how Bend's parser writes a later mention of a matched variable). Uses add along a path and take the larger across the arms of a match and of `Bool.pick`; a use inside a lambda counts once, since the closure is linear itself and using it twice is caught on its own variable. `Data` is what `ty_data` says or what Bend's kinding checks at `Kind(&2)` (a type parameter declared `Data`). A def of Base that breaks the rule (`Array.fork`) is emitted as a function that signals, so `--base` still builds. The check is what makes the pass safe across packages: with `--iface` a module's functions fill in cells whatever their importer does.

- **Consumers:** a function with a parameter `p` of such a type, whose every use is an init form `(S-slot p)` of the `let*` its body starts with, or an end of the body (`p` itself, as `rebuildCl` leaves a record made from `p`'s own slots). Where the body ends in `(make-S ..)`, the arguments are computed and then stored into `p`'s slots with `setf`; a slot whose argument is the variable read from that slot is not stored again, and its read goes.
- **Makers and twins:** a function returning `S` (not a loop), some end of which makes an `S` or calls another maker, as it was emitted. Where a consumer ends in a call of a maker `f`, it calls `f$r` with `p` as the first argument; the twin, built from `f` as emitted, fills in that cell wherever `f` would make a record. An end that makes no record is left as it is, and the cell is dropped.
- **Two values, two cells:** `emit_hold` binds a form once when the same text is already bound in the scope, which makes two values one Lisp object. It does so only for a Data value (by the kind of the term's type: an annotation, a literal, a constructor, a full call of a def), a variable or a forced variable. Two `mk(k)` records or two `Array.new` arrays stay two objects, since either may be updated in place.
- A type's ftypes name the type (its own `deftype` when the constructor has another name); both names lead to the constructor's struct.
- **Ends** are found through `let`, `let*`, `progn`, `if`, `cond` and `the`.
- A reused type's slots lose `:read-only`. A record passed in by the host is filled in, as an `Array` passed to `Array.set` is: the host must not use a value after passing it in.
- **Off:** with `--arena` (a heap cell must not come to point into an arena), when an emitted def is `@unsafe` (it may use a Type value twice), and for types from another package (`--iface`, Base).
- **Report:** `--report reuse` prints a line per parameter of a reused type that its def reads a field of, where the def returns a record of that type it builds (makes one, or calls a def that returns one): the cell filled in, or the check that stopped the pass there. A type from another package is no candidate: the pass does not know it as a reused type.
- **Effect:** the hub's json writer `W` made a new record per byte written: json allocates 289 -> 148 MB per 1 MB round trip, mean time 81 -> 71 ms (best 50 -> 47 ms). csv and markdown have no such type and emit the same code.

### Pairs Kept in Values (`pairCl`)

A Bend pair is a `tuple` struct, and `A & B & C` is `(A, (B, C))`: two of them. Most pairs a function returns are taken apart by the caller at once, so the Pair Values Pass keeps them in values instead (the comment above `pairCl` has the rules in full):

- **Split twins `<f>$s<i>`:** a parameter that is only read apart (through `tuple-fst`/`tuple-snd`, the names bound to it, a loop's psetq handing it back, a return of it whole) is taken by a twin as its components. A call uses the twin where the argument there is a pair being made (`make-tuple`, an array read, a call returning one); a lazy loop parameter set to a pair goes on in the twin from that round.
- **Value twins `<f>$mv`:** a function returning a pair, some end of which makes one, has a twin returning the components as multiple values, for callers that take the pair apart.
- **Nested pairs:** a component that is itself a pair is taken apart too, to any depth, where the same rules hold at that depth: the component is read only apart in the body taken apart above it, its Bend type is a pair (`PAIR_PARTS` keeps each component's type and, for a pair, its components'), and every value the loop's psetq puts in the slot has a pair there by what it is (a pair made there, or a call whose return type has one), since a mutual loop's arms share a slot. A call takes an argument apart as deep as both the twin allows and every end of the argument makes it; a value twin returns as deep as the caller wants and the function's ends make, a shallower end read apart there. A `let*` of a pair being made that the rest reads only apart binds its leaves with `multiple-value-bind`. A component kept or passed on whole stays a `tuple`.
- **Names:** a twin's name gives each split parameter's index and, past one level, the paths (`f`, `s`) of the deepest components taken apart, joined by `x`; the leaves are `v$f`, `v$s$f`, `v$s$s`. So `run_go$s1s` takes parameter 1 apart as `a`, `b`, `c` of `(a, (b, c))`, `f$s0f` takes `((a, b), c)` apart, and `f$mvss` returns the four values of `A & B & C & D`. One-level twins keep their names (`$s1`, `$mv`, `$s0_2$mv`). A function gets at most 8 twins.
- **Records:** a value of an `is Data` type with one constructor (`type W64 is Data: W64{hi: U32, lo: U32}`) is taken apart by the same rules, to any depth, alone or inside a pair or another record. Its maker and its readers (`make-w64`, `w64-hi`, `w64-lo`) stand where `make-tuple`, `tuple-fst` and `tuple-snd` do; `PAIR_PARTS` keeps the kind of each product (`ProdKind`: its Lisp type, maker, readers and names). The leaves have the slots' names (`v$hi`, `v$lo`), and a twin's name gives a field on a path as `r` and its index: `f$mvr0` returns a record whose first field is taken apart too. A Data record is never written into and its fields are never thunks, so the fields in values are the record. An `is Type` record stays whole: the Cell Reuse Pass fills it in place.
- **Records passed on:** code takes a pair apart where it gets it, and passes a record on: `sip.block` hands `m` to `sip.post`, which hands it to `W64.xor`, and only `W64.xor` reads the fields. So a record parameter may also stand whole in two places, where its twin makes no record that the caller did not make. One is as an argument that a def of the same file takes apart: the call uses that def's split twin and hands on the leaves. The other is as a field of a product made where that product is taken apart: as such an argument, or at an end of the body, where a value twin returns the field's leaves among its values. A parameter passed on is taken apart when the parameter it is passed to is, so the pass starts with every parameter taken apart and drops each one whose use fails, until none does. A `let*` of a record being made may likewise put it whole into the product its body ends in. These rules are for records only: a pair used whole stays a `tuple`. A record put into a list, kept in a pair that stays whole, handed to the host, or passed to a def that keeps it whole is a struct there, and so is a record parameter that a loop sets to another of its parameters.
- Twins declare each leaf with its component's type when that is one of `PAIR_PART_TYPES` (the numbers, `boolean`, `simple-vector`, `list`, `tuple`), and `t` otherwise, at every depth.
- Nothing runs sooner than it did, the original function stays for every other caller (public wrappers, `#'f`, a pair kept whole), twins are made only for calls that use them, and a component taken apart is never a thunk: a pair's components are values made before it.
- **Report:** `--report pairs` prints, for each def whose Bend type has a pair parameter or a pair result, the twins made and what each takes apart or returns as values, and for a pair parameter or result no twin covers, the check that stopped it (`pairParamUse` names the use that is not a read apart). A twin that declares a leaf `t` says so in its line.
- **Effect:** the hub's json parser scans with a loop on `Array<U32> & U32 & Bool`, refilled each byte: one level left a `(U32, Bool)` tuple per byte, 941k per 1 MB parsed. Taken apart to the leaves, json allocates 75.6 -> 42.7 MB per 1 MB, mean time 45.5 -> 38.7 ms (GC 4.2 -> 0 ms). csv and markdown have no nested pair to take apart and emit the same code.

---

## 4. Control Flow, Tail Loops, Lambdas, and Scope Hygiene

### Arity Hoisting (`fun_of`, `def_raise`)

Bend definitions frequently bind leading arguments inside nested `match` expressions or return curried lambdas (`f(k: Nat) -> Nat -> Nat: (x) => ...`). `def_raise` counts lambdas exposed under outer `Lam`/`Mat` wrappers up to the checked telescope arity so those functions compile as flat multi-argument Lisp `defun`s instead of allocating intermediate closures per call. Higher-order closure values compile to `lambda` / `funcall`.

### Tarjan SCC Tail-Loop State Machines (`loop_of`, `cl_func`, `arm_self`)

- Every strongly connected component (SCC) under mutual or self tail calls in `loop_of` compiles to a single `(cl:prog ... :loop ...)` state machine.
- Single-function self-tail loops update parameter registers `$0, $1, ...` via `(cl:psetq ...)` and jump `(cl:go :loop)`.
- Mutual tail-recursive SCCs include a `$pc` dispatch tag alongside parameter slots.
- Non-tail recursive calls remain standard Lisp function calls returning via `(cl:return ...)`.
- **Loop register types (`loopTypesCl`)**: SBCL applies a proclaimed `ftype` to a function's arguments at entry only, so a parameter set by `psetq` reads as type `t` from the second round on (generic arithmetic, full-call `aref`). A single-def loop declares each non-`t` parameter type of its `ftype` inside the `defun`; lazy parameters (`t`) and `$pc` loops are left undeclared.

### A Record Rebuilt From Its Own Fields (`rebuildCl`)

Base's `Bytes.concat.total` takes each `Bytes` apart and passes `Bytes{l, buf}` on: `(make-bytes _l_0 _buf_0)` with `_l_0` bound to `(bytes-len _t_0)` and `_buf_0` to `(bytes-buf _t_0)`. That is a copy of `_t_0`.

- **When:** `(make-X a1 .. an)` where each `ai` is a variable bound by a `let`, `let*` or `cl:prog` to `(X-fi v)`, the struct reader of slot `i` of the same constructor, with one variable `v` for all. The constructors are the emitted ones with fields (`rebuildCtors`: no native type, word or runtime struct); a make or reader name two constructors share would be neither's, though `symtab` keeps them apart. A sum type's constructors are separate structs, so `SA{x, y}` taken apart and made into `SB{x, y}` is a new record.
- **Why it is the record:** the reader proves `v` an `X`: under `(safety 1)` a struct reader checks its argument's type, and `cl_match` emits one only in the arm whose test is `(X-p v)` or the sole arm of a one-constructor type. The fact `ai = (X-fi v)` is kept from the binding to the make only while `ai` and `v` are the variables the binding saw: a `let`, `let*`, `multiple-value-bind`, `lambda` or `cl:prog` that binds either name again hides it (any other binding form, such as `dolist`, hides every fact), and a def that sets either name (`setq`, `psetq`, `setf`, `multiple-value-setq`, `push`, ...) anywhere keeps none about it. A def that writes into a place naming `v` keeps none about `v` either. Of the passes, only `reuseCl` writes slots, and it runs later; it fills in a Type-kinded record a function holds the only reference to, and a callee could do that to `v` only if `v` were passed on after being taken apart, a second use Bend does not allow a Type value (an `@unsafe` def turns reuse off for its unit). A Data record is never written into.
- **What:** the make becomes `v`. A binding of a reader whose variable nothing else reads goes, with its names in the `let`'s declarations. The pass runs on the defs as `peelCl` leaves them and before `unwindCl`, so a hole that rebuilt the record reads `v`: a frame pushes one value, and the unwind makes no record. A def it does not change keeps its text.
- **Reuse:** a parameter whose record a branch now hands back whole is still a consumer for `reuseCl`: an end that is the parameter itself is the end that would have filled it in with its own slots, so the other ends still fill it in.
- **Where:** csv 3 makes (`Bytes.concat.total`, `csv.enc_only`, `csv.parse`), json 4, markdown 10, the regex core 16, host-app's shared image 67.
- **Result:** csv's big input conses 120 MB instead of 142 MB, 456k fewer `BYTES` (1,259,939 -> 803,960) and one cons per element less in `concat.total`'s frames; json and markdown allocate within 1 MB of what they did.
- **Report:** `--report rebuild` prints a line per make whose every field is a name bound to a field read off a record of the same constructor: the record it is, or why not (fields out of order, or from more than one record; a name or the record set or bound again in between). A make from another constructor's fields gets no line.

### Heap Frames (`unwindCl`)

A function that calls itself on the rest of a list and then does something with the answer, such as `(x + 1) <> inc(t)` or Base's `Bytes.concat.total` (`concat.total.con(x, concat.total(t, n + l))`), is one frame of the Lisp control stack per element as emitted; a thread's stack is a few megabytes.

- **When:** a value the function ends in holds a call to itself that is always evaluated: an argument, at any depth, of calls, constructors, `cons`, `bforce` and `+ - * 1+ 1-` (`sx_self_path`). That value is the call in a hole, `E[$r]`. A call under a thunk, a lambda, `cond`, `if`, `and` or `or` stays a call; so does a value that reads, sets or binds a variable with one of the pass's own names (`$0`.., `$k`, `$r`, `$ra`, `$rb`, `$rp`, `$c`). A Bend function's name is also `$` and its own (a function `c` is `$c`), but only at the head of a call, which is not a variable: Lisp keeps the two apart, so such a call is taken as any other. The emitter's locals are `_…`.
- **What:** the function becomes a loop. A site pushes onto `$k` the values of the variables the hole reads (`sx_free`, taken from the bindings the walk saw around the site, in the order the hole first reads them), and, when the function has more than one site, the site's number on top; then it sets the parameters to the call's arguments and jumps back. A value the function ends in goes to `$r`, and the function goes on at `:unwind`: while `$k` holds a frame, it pops the site's number (`cl:case`), binds the hole's variables to the values popped, newest first, under their own names, and sets `$r` to the hole. The hole's code is the site's, written once, in the function. A frame costs one cons per value its hole reads (one when it reads none) and one for the site's number. The values are pushed when the site runs, which is what the closure saw: the parameters are bound anew each round, and a hole that reads a parameter register stays a call.
- **Pairs:** when the function is declared to return a tuple and every hole reads `$r` only through `tuple-fst` and `tuple-snd`, none of them under a `lambda`, a `make-bthunk` or another form that can run later (`SX_DEFERS`: such a read would see the pair a later frame left in `$ra` and `$rb`; the function then carries `$r` whole), and ends in `(make-tuple a b)` or `$r` (seen through an inlined function that takes `$r` as it is, which `sx_expand_r` replaces by its body with the other arguments bound in a `let`), the pair goes through the frames in `$ra` and `$rb`, set by one `psetq` per frame, and the function returns `(make-tuple $ra $rb)` once. That tail is a pair being made, so `pairCl` gives the function a `$mv` twin that returns the two as values and makes no tuple at all.
- **Closures:** a hole that reads a name that looks like a local (`_…`, `$…`) which the walk did not see bound keeps a closure: its frame holds `(cl:lambda ($r) E[$r])`, which the unwind calls. `--report frames` prints, for each function that calls itself other than as a loop's round, its calls on the heap, how many of them are closures, the calls left on the stack, and whether the pair goes through in two values; or why no call went to the heap (no value it returns holds a call, or each is under a form `sx_self_path` does not follow). None of host-app's cores, markdown's, the regex core's or csv's keeps one.
- **Where:** csv's `Bytes.concat.total`, 23 sites in markdown (17 of them carry a pair), 31 in the regex core, 58 in host-app's shared image.
- **Result:** csv's big input conses 142 MB instead of 165 MB: the closure (32 bytes) and the `(tuple cons fixnum)` (32 bytes) per element are gone, one cons (16 bytes) is added for the second value the hole reads. The Rebuild Pass, which runs first, gives the hole the `Bytes` itself, not its two fields: one value a frame, 120 MB.

### Pattern Matching & Scope Hygiene (`cl_match`, `withScope`, `ignorableBinds`)

- **Constructor & literal dispatch (`mat_rows`, `mat_lits`, `mat_ctrs`)**: nullary constructors compare via `eq` against `+ctor+`; boxed structs check `<ctor>-p`; `Nat` successor patterns subtract constants (`nat_peel`); literal ranges and values dispatch via `cl_lits_cond`; empty types (`Efq`) emit unreachable branches.
- **Unused binding suppression (`ignorableBinds`, `rest_use`)**: unused variables bound in `match` arms or proof-carrying telescopes are suppressed or annotated with `(declare (ignorable ...))` so SBCL emits zero unused-variable style warnings.
- **Short-circuiting `Bool.and` / `Bool.or`**: compiled directly to Lisp `(and ...)` / `(or ...)` lexical special forms.

---

## 5. Call-by-Need Strictness & Lazy Thunks (`sx_strict`, `LAZY`)

Unconditional call-by-value breaks pure Bend programs when an unforced branch would diverge or blow up, while thunking every argument destroys inner-loop performance and builds deep thunk chains.

1. **Syntactic strictness prover (`sx_parse`, `sx_strict`)**:
   - Emitted Lisp definitions are parsed into S-expression trees (`Sx`), and `sx_strict(body, param)` determines whether `param` is forced on every terminating control path across `let`/`let*`, `cond`, `if`, `and`/`or`, `prog`/`progn`, and interprocedural strict parameter positions.
   - `sx_parse` reads strings (with `\` escapes), `;` comments and characters (`#\|`) as Lisp does, but not a `|` or `\` in a symbol (`|a b|`, `a\ b`) or a `#|…|#` comment. The passes that read a def back and print it again (`buildCl`, `fwdCl`, `rebuildCl`, `pairCl`, `reuseCl`) leave a def that holds one of those as it is (`sx_unreadable`); a `|` in a string literal does not stop them. The emitter writes neither form itself.
2. **Fixed-point convergence (`LAZY`)**:
   - Unproven parameters enter `LAZY` (`--report eager` prints a line for each). Iteration repeats until convergence.
3. **Once-memoized thunks (`bthunk`, `bforce`, `bpass`)**:
   - Non-trivial expressions at lazy call arguments wrap in `(bthunk (lambda () expr))` (`lazy_arg`); atoms/locals pass directly through `(bpass val)`.
   - `(bforce x)` executes the thunk at most once, caches the value, drops the closure reference for GC, and returns the cached result thereafter.
4. **Self-tail accumulator invariant (`own[i]` check in `cl_func` / `lazy_arg`)**:
   - When a self-tail update passes a lazy parameter back into its own accumulator position (`acc === own[i]`), wrapping another `bthunk` each step would build an `O(N)` thunk chain that overflows the call stack when eventually forced. `lazy_arg` detects self-tail accumulator edges and evaluates them eagerly so loops stay `O(1)` stack and space.
5. **`Bool.pick` is an `if` (`cl_call`)**:
   - Base's `Bool.pick(c, a, b)` forces exactly the argument `c` selects, so a call emits `(if c a b)`, each arm in its own scope, instead of a thunk for each arm. Bend code writes most if/else chains as `Bool.pick`, so these thunks were 33–87% of all thunks in the hub's csv, json and markdown packages.
   - A self call in an arm is now in tail position, and the loop passes (`unwindCl`) turn it into a loop round. `sx_tails` moves a `(the t ...)` around a branch onto its arms, so the declared value type of a pick does not hide those calls.
   - `--report pick` prints, per def that calls `Bool.pick`, how many calls became an `if` and, for those that did not, the condition in `cl_call` that kept them calls.
6. **Cheap arguments are computed before the call (`cheapSx`, `beager`)**:
   - A thunk exists only so that work the callee may not need is not done. When the argument is a few operations that always end without an error, computing it costs about as much as making the thunk, so `lazy_arg` passes `(beager expr)` instead. `beager` is an inline identity; `sx_strict` reads it as no use, so the `LAZY` masks are what they would be with a thunk there.
   - Cheap (`cheapSx`): constants and variables; U32 and Bool operations, comparisons, `if`/`cond`/`let*`/`the` of cheap forms; constructors, field reads and constructor tests; an array read (`array-get`, `array-get-as`: every array has 2^d ≥ 1 slots and the index is masked, so a read always ends); a closure (made, not run); a call of a def in `CHEAP_DEFS`. At most `CHEAP_MAX` (64) forms, a called def charged its body; Bytes' `peek` costs about 42. Not cheap: any other call, Nat arithmetic (it fails on overflow), division, F32 work (a comparison with a NaN signals under SBCL's float traps, so F32 comparisons go through `f32-lt` and kin, not `<`), string work, and `(bforce p)`.
   - `CHEAP_DEFS`: a def that is not a loop and whose emitted body is cheap. It is rebuilt in each round of emission, callees first, so a recursive def never joins and a def that comes to read a parameter through `bforce` drops out.
   - The pair pass (`pairCl`, see §3) drops every `beager` before it reads a body, and takes apart a pair argument that ends in a pair being made through `let*`, `if`, `cond` and `the` (`ends`). An eager array read at a computed index is such a `let*`; without this a loop parameter that used to get a thunk, which the pass took apart, would get a whole tuple each round. A byte loop over Bytes (`peek` passed to the next round) now makes neither a thunk nor a tuple per byte: the hub's json package allocates 44% less and runs 45% faster, csv 38% less and 28% faster.
7. **Thunk-free lazy parameters (`THUNKFREE`)**:
   - A lazy parameter that no call site in the unit passes a thunk holds a value on every call. It is read without `bforce` and keeps its real type in the `ftype`, so loops over it are typed. The flags start true and a round of emission turns false every parameter some call site passed a thunk (`THUNKED`); they only turn false, so the rounds settle. `--report eager` prints each lazy parameter as `applied` when it is thunk-free, else `declined` with the first call site that passed it a thunk and why that argument is not cheap (`THUNK_WHY`).
   - Off with `--iface`: a core of another module may call any def of the unit and pass it a thunk.
   - The hub's csv package ran 47% faster and allocated 55% less (json 3%, markdown none: its cost is strings); the regex core 10–35%.
   - The accumulator rule (item 4) applies only to an `acc` read through `bforce`. A thunk-free `acc` holds a value, so no chain can form, and a round argument that is not cheap stays a thunk; that marks `acc`, which is then read through `bforce` and the rule applies.

---

## 6. Lazy Strings, Rope Concatenation, and Loop Register Peeling

### Runtime String Representation (`bend-str`)

1. **Flat `(simple-array character (*))`**: canonical representation at host boundaries.
2. **`bstr-slice` (`base`, `start`, `len`)**: O(1) slice cursors for non-copying `String.tail` and prefix peels.
3. **`+ascii-strings+`**: pre-allocated 128-entry cache of 1-char strings for ASCII code points `0..127`.
4. **`bstr-store` copy-on-escape**: a slice stored in a constructor field or a list is copied into a right-sized array when it is under a quarter of its source, so a stored slice keeps alive at most four times its own length. A longer slice is stored as it is: a parser that keeps the rest of its input in a field would otherwise copy that rest at every step (markdown's 300 KB document copied 0.9 GB this way). A `String` inside a returned structure can therefore be a flat string, a slice or a rope; read it with `bstr->string`.
5. **`bstr-cat` binary ropes (`+bstr-link-min+ = 64`)**:
   - Concatenations below `+bstr-link-min+` copy into a flat simple string immediately.
   - Larger concatenations create an O(1) `bstr-cat` rope node; `bstr-flatten` / `bstr->string` materializes a rope into one string without recursion. It fills the string from the back: a node with one side already flat copies that side into place and goes on into the other, so a chain built on either side is walked with no stack at all. Only a node with two unflattened sides pushes one of them, so flattening a chain conses nothing but its string (a cons per node before: 33 MB of JSON's 148 MB).
6. **Head of a rope**: both sides of a `bstr-cat` are non-empty, so `bstr-head` reads the first character of its leftmost leaf without flattening it. An output built in reverse by prepending, whose head is read at every step, stays linear. `bstr-con` puts an ASCII character before a long string as the shared one-character string from `+ascii-strings+`, not a new one.

### String Builder Loops (`buildCl`)

A self-tail loop that builds a string one character at a time, such as `Bytes.to_string` walking its bytes from the end, sets an accumulator parameter to `(bstr-con c (bstr-store acc))` at every jump. Each round made a `bstr-cat` node, 48 bytes per character, and the chain stayed alive until it was flattened.

- **When:** every jump of the loop sets the parameter so, and the loop reads its value nowhere else but in its returns (not inside a thunk or lambda there). One loop may have several such parameters.
- **What:** the call keeps the characters in a buffer local to it, filled from the back (`bsb-con`, doubling when full). The buffer starts as `""` and gets 16 characters at the first `bsb-con`, so a call that adds no character allocates nothing. The parameter keeps the string the call started with. A return binds `(bsb-done buffer start acc0)` once and reads that: the buffer's characters joined in front of `(bstr-store acc0)`. `bstr-store` is there for the same reason `bstr-con` calls it: a short slice of a large string is copied, so the result never keeps the large string alive. The jump still sets the parameter, to itself, through `(cl:progn (multiple-value-setq …) param)`, so each character is computed where it was among the other arguments.
- **Result:** JSON's `to_string` with flattening 15.6 → 1.9 ms and 85 → 13 MB for 1 MB of output.
- **Report:** `--report build` prints a line per parameter of a loop that a call of itself in tail position sets to `(bstr-con c x)`: applied, or the check that stopped it.

### Forward String Loops (`fwdCl`)

A function that returns characters and strings in front of a call to itself on the rest, such as markdown's `clean` (`SCon{c', clean(t)}`) or `esc` (`+r = esc(t)`, then `"&amp;" ++ r` or `SCon{c, r}` by arm), is emitted as it reads: `(bstr-con c (bstr-store (clean t)))`. That is one frame of the Lisp control stack and one rope node per piece; `clean` over markdown's 300 KB input was 300,000 frames, the whole of its 11.45 MB stack peak, and 9.6 ms and 30 MB per pass.

- **When:** every value the function can end in is either a string with no call of the function in it, or pieces in front of one call of it: a `bstr-con` (a character) or a `bstr-append` (a string) whose right operand is the call, or a variable a `let*` bound earlier on the same path to such a form (possibly through other such bindings, as `String.join.go` does). The call and the variable are read nowhere else, and a variable bound to the call is read on every path through its scope. A function already a loop (a self tail call elsewhere) keeps its jumps. Mutual recursion, results that are not strings, and a call read twice, inspected or passed on stay as they are.
- **What:** the function becomes a loop. Its buffer is in the `cl:prog`'s variables, `$fb` below `$fp`, `""` at first. A round with pieces writes them in order (`bfwd-con` a character through `bchar`, as `bstr-con` does; `bfwd-append` a string's characters; doubling when full), sets the parameters to the call's arguments, and jumps back. A return of a base string returns `(bfwd-done $fb $fp base)`: the base as it is when no round wrote anything, else the buffer's characters joined in front of `(bstr-store base)`, so a short slice of a large string is copied, as `bsb-done` does. A bound call's binding is replaced by bindings of what it evaluated there, a piece or an argument, each to a temporary unless it is a name bound once or a constant; so each is evaluated at most where and as often as it was, and an `if` arm not taken still is not. The parameters are bound anew each round, as `unwindCl` does, so a thunk made in one round keeps that round's values. The loop has the emitted loop's shape, so `peelCl`, which runs after it, carries a string parameter as an index (`clean` and `esc` allocate no slice per character). `buildCl`, `unwindCl`, `pairCl` and `reuseCl` leave the function alone: it has no self call, and its `cl:prog` has variables.
- **Where:** markdown's `clean`, `cnl`, `esc`, `href`, `lower_s`, `r.inl`, `p.inl`, and Base's `String.take`, `String.repeat`, `String.join.go`, `String.concat`, `String.from_list`, `String.to_upper`, `String.to_lower`.
- **Result:** markdown runs in the control stack SBCL itself needs to start (192 KB; 12 MB before) and its 300 KB input in 75 ms instead of 88 ms best, 471 MB consed instead of 527 MB.
- **Pairs:** `pairCl` leaves a rewritten function alone, so a pair it passes to itself stays a tuple each round, where without the pass the self call's twin would take it as two values. None of the functions above takes a pair.
- **Runtime:** `bfwd-*` is in a core's runtime only when one of its functions uses it, and in the shared `--runtime` file.
- **Report:** `--report fwd` prints a line per function with a character or a string in front of a call of itself (or of a name bound to one): applied, or where the walk gave up.

### Two-Pass Loop Register Peeling (`peelCl`)

- **Pass 1 (`$peel` generation)**: scans emitted `defun`s for slice-walking functions checking `bstr-empty-p`/`bstr-head` and stepping via `bstr-slice-tail`, emitting a sidecar `$fn$peel (base idx end ...)` loop that indexes `(char-code (schar base idx))` directly.
- **Pass 2 (caller & tail-call rewrite)**: rewrites entry sites and self-recursive tail calls to unpack `(bstr-slice ...)` once into `(base idx end)` fixnum cursor registers, achieving **zero slice allocation per character**.
- **Pass 3 (string cursor, `cursorCl`)**: a loop pass 2 leaves, because its string also goes to other calls, keeps that string as a cursor: the values `bstr-span` gives on entry, its characters (base), the index of its head and the end. The loop is a candidate when the parameter's type is `bend-string-val` (never a thunk), it walks it (a `bstr-tail`, or a call that returns a suffix of it: a loop that steps only through such a call, with no `bstr-tail` of its own, is one), and every value its `psetq` gives it is a cursor of the same string.
  - **Uses it keeps:** `bstr-empty-p`, `bstr-head` and `bstr-length` read at the index; a `bstr-tail` bound to a name is the index plus one; the `psetq` sets the index; a call passes `(base index end)` to a callee that takes a cursor at that position: a pass-1 reader through its `$peel` variant if it passes the same capture checks as a `$cur` variant; otherwise a reader that captures the string receives a slice. Other eligible callees use their variant `<g>$cur<j>` (`j` the positions, joined by `_`), which has its own `ftype`. Calls evaluate strict arguments once and in their original order, even when `$peel` takes the computed index after other arguments.
  - **Callees:** a callee takes a cursor at parameter `j` when every use of that parameter, and of the names bound to its tails, is one of the uses above, or a value it returns. Every value it returns is then a suffix of the parameter (`""` is the suffix at the end), and its variant returns the index of that suffix (`(values fixnum &optional)`), which the caller binds as the index of a name. Which callees take a cursor is a greatest fixed point over all defs: a callee that passes the string on to one that does not, does not; a call of the def itself takes none. A variant is made only for calls that use it, at most `CUR_VARIANTS` (8) per def; past that a call passes the slice. A loop that is declined after it asked for variants gives them back, so they take no place under the cap.
  - **Cap fallback:** when the cap refuses a variant inside another variant whose returned suffix came through it, that variant returns a string, not an index: its parameter is marked as returning no suffix, the fixed point is run again, which takes the mark on to every callee that returned that suffix in turn, and the loops are gone through again. A loop that stepped through one of those keeps its string (`--report peel` says the cap stopped it); every other loop keeps its cursor. Each try takes a parameter out of the suffix set and none goes back, so the tries end, with no limit to hit; the fixed point ends for the same reason.
  - **Refused variants:** a variant whose body cannot be made in cursor form is not made, and no call names it: its loop's `psetq` given a string, not a cursor of its own (a variant it steps through was refused by the cap, or refused itself), a closure that reads the loop's own string, or a form the pass does not follow (`flet`, `function`, a `setq` of the string, ...). It joins a set of refused variants, the fixed point is run again with a call to it passing the string to the def itself, and the loops are gone through again; a variant that passed its cursor on to it is then refused in turn, or makes the slice there. Each try refuses one more variant and none comes back, so the tries end.
  - **Other uses:** a use of any other kind (stored in a record, put in a list or a string, captured in a closure or a thunk, passed to a callee that takes no cursor, returned) gets the slice from the index to the end, made at that use only: the slice the code before the pass held there, through the same base, so `bstr-store` copies it out as before. A closure or a thunk outlives the round that makes it, so each string it captures is bound to its slice where the closure is made, around the `lambda` (around the `make-bthunk` of a thunk), and its body, not run there, reads that name as a string: the closure holds the slice, or `""` at the end, never the base and an index, which would keep the whole base alive while it lives. A closure never reads the loop's own index, which the `psetq` changes; a loop where one would is declined.
  - **Twins:** `pairCl` recognises a loop wrapped in `bstr-span` and keeps the cursor in its twins. Its jump from the loop to a twin passes the slice from the index, made once per jump, which the twin's `bstr-span` takes apart again.
  - **Read back:** the pass reads the defs back as s-expressions; a def whose text holds more than one defun, or that it cannot read back, keeps its text.
- **Report:** `--report peel` prints a line per loop over a string: `applied, its string read in place` (pass 2); `applied, string s carried as a cursor through <callees>; a slice made where it is <uses>` (pass 3, the callees that take its cursor, the uses that make a slice); or `declined: <the check that stopped it>`.

---

## 7. Common Lisp Symbol & Package Hygiene (`symtab`, `CL_LOCKED_SYMBOLS`)

Common Lisp's reader defaults to case-insensitive symbol interning and SBCL locks every ANSI `COMMON-LISP` symbol:
- **Collision avoidance (`symtab`, `CL_LOCKED_SYMBOLS`, `CL_RUNTIME_SYMBOLS`)**: checks constructor symbols, makers (`make-sym`), predicates (`sym-p`), nullary singletons (`+sym+`), and slot accessors (`sym-field`) against ANSI CL locked symbols and runtime helpers, disambiguating with module stems, `bend-*`, or numbered suffixes, and declaring `(:shadow ...)` on `(defpackage ...)` when needed.
- **Slot disambiguation (`clSlotSym`)**: fields named `p` (colliding with `<ctor>-p`) or matching CL constants/locked symbols (`t`, `nil`, `pi`, ...) are suffixed with `-slot`.
- **Sum type vs constructor (`symtab`)**: multi-constructor ADTs whose name matches one of their constructors emit `*-type` for the `deftype` union.
- **Kebab & exact wrappers (`clPublicSym`, `clExactSym`)**: public exports normalize `_`/`.` to `-` (`foo-bar`) and also export lowercase `foo_bar` when different.
- **Modular linking**: `--package`, `--runtime-package`, `--base-package`, and `--iface <dir>` (one package per module).

---

## 8. Compiler Scaling & SBCL Hardening

- **Global policy**: `(declaim (optimize (speed 3) (safety 1) (debug 0)))`; with `--debug`, `(declaim (optimize (speed 1) (safety 3) (debug 2)))` (`POLICY_DEBUG`), see below.
- **Inline budget (`INLINE_MAX`, `INLINE_EXP_MAX`, `NO_INLINE`)**: functions are marked inline only when body length `<= INLINE_MAX` (`400`) and expanded inline cost `inlineCallsIn(body) <= INLINE_EXP_MAX` (`1200`). When `reachableDefs.length > HUGE_UNIT_DEFS` (`3000`), `refCount < 2` helpers are marked `SINGLE_CALL` and not inlined, unless their one caller is inlined and itself referenced at least twice (then the helper has as many call sites as that caller and is no lookup-table node); their Pair Values Pass twins still are, when a twin's own body passes the size checks and each caller stays within its budget (`pairInline`).
- **Huge-function downgrade (`HUGE_BODY_LEN`, `INLINE_CALLER_MAX`)**: definitions exceeding `8000` characters or `30000` expanded inline characters downgrade locally to `(declare (optimize (speed 1) (safety 1) (debug 0) (compilation-speed 2)))` and emit `(declare (notinline ...))` so large generated tables compile quickly within bounded SBCL heap. A tail-recursive loop is exempt from the `8000`-character test and downgrades only past `30000` expanded characters: with `compilation-speed` above `speed`, SBCL skips copy propagation, local inline expansion and full constraint propagation, which made a 10k-character DFA loop run 2-3x slower. In a `--debug` build the local declare is `(speed 1) (safety 3) (debug 2) (compilation-speed 2)`: it lowers nothing below the debug policy.
- **Debug builds (`--debug`, `DEBUG`, `hugeDecl`, `debugRuntimeCheck`)**: only the policy lines differ from a normal build (`test/debug.test.ts` checks every fixture), so a failure is reproduced in the code that failed. `debug 2` keeps a frame for every full call (with `debug 0` SBCL merges tail calls, and the def a public entry tail-calls is gone from the backtrace) and its arguments; `safety 3` checks every declared type at run time, so an emitter's wrong declaration signals instead of being trusted. Inlining is SBCL's as before: a def the emitter declaims inline has no frame of its own. Cost on the `json` bench core: compile 420 → 485 ms, fasl 382 → 528 KB, `json-doc` 39.5 → 52.5 ms, the same bytes allocated. The runtime file (`--runtime`) takes `--debug` too, and defines `*debug-runtime*`; a debug core that uses a runtime package carries its own `POLICY_DEBUG` line (the runtime's `declaim` is global once its fasl loads, and would otherwise be the core's) and signals at compile and load time when that variable is missing.
- **Backtrace translation (`src/backtrace.ts`)**: reads the `<stem>.map.json` files of the Origins section and appends `[bend: <def> <file>:<line>[, <variant>]]` after each emitted name in a text; `emittedFrames` keeps the error's lines and the frames whose function (the frame's head: a name, or a `(LAMBDA … :IN …)` / `(FLET … :IN …)` form) belongs to a mapped package. The image holds nothing of Bend's: the map is the only source.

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
| **`EMIT_CL_FAIL` / `SBCL_ERROR` / `SBCL_WARN`** | **0** | **133 / 133** valid pure Bend packages compiled cleanly to native SBCL FASLs. |
