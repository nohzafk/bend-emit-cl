# Proved in Bend 2. Run Natively in the SBCL Image.

*What `bend-emit-cl` is, where it sits in the compiler stack, what makes it unusual, why it targets SBCL instead of Chez Scheme, and why pairing Bend 2 with SBCL resolves a classic language-design trade-off.*

---

## 1. The problem that built it

Suppose you are building a long-lived system whose core decisions must be right for *every* input, not just the inputs your test suite happened to cover: turn state machines, tool-vetting and permission logic, streaming wire codecs, regular-expression engines, context folding, and component activation/undo laws.

[Bend 2](https://github.com/HigherOrderCO/Bend) is unusually well suited for writing those decisions. It has dependent types, kernel-checked proofs, termination checking, and Quantitative Type Theory (QTT) erasure so proofs and type parameters vanish at compile time.

Bend 2 already ships two execution paths:

- **JavaScript**, targeting V8/Bun; and
- **Bend Native**, compiling to C (and Metal/CUDA) with a custom reference-counted parallel runtime.

So why build a third compiler targeting **Common Lisp and SBCL**?

Because of the architecture around the cores. In `host-app` — a coding agent harness that loads more than 70 proved Bend cores into a single process — the system is split sharply in two:

- **The cores only decide.** They are pure, total, proved in Bend 2, and never touch I/O.
- **The shell lives in an SBCL image.** It runs structured concurrency (`cl-scope`), streaming TLS/HTTPS (`cl-https`), a Cordis component host, an interactive REPL, and fault handling that parks a failing task *on its live stack* so a human or repair turn can inspect it, fix it, and continue.

Compiling to C produces a closed native binary; you cannot easily embed 70 proved modules into a living Lisp image without crossing an FFI or IPC boundary on every call. Compiling to JavaScript leaves you in a dynamic JIT runtime without SBCL's native image, conditions, and restarts.

`bend-emit-cl` exists to close that gap: **keep the proofs and single source of truth in Bend 2, and compile the pure cores directly into native machine code living inside the SBCL image.**

---

## 2. Positioning: an optimizing middle-end with SBCL as the backend

The name `bend-emit-cl` comes from its lineage beside Bend's JavaScript emitter (`bend-emit`), which makes it sound like a thin syntax transpiler. It isn't.

The accurate mental model is a three-stage compiler, directly analogous to `Bend Native → C → Clang`:

```text
.bend + PROOF.bend
  │
  ▼  Frontend: Bend 2 (vendor/bend)
Dependent type checking, proof checking, termination checks, Quant=0 erasure
  │
  ▼  Middle-end optimizer: bend-emit-cl
Reachability pruning, helper sinking, tail/cell/frame loops, product & sum unboxing,
linear record reuse, niche Maybe & fixnum enums, string cursors & buffers,
dense lookup tables, package hygiene, typed CL lowering -> .lisp
  │
  ▼  Native backend & runtime: SBCL
Type propagation, unboxing, register allocation, x86-64/ARM64 machine code (.fasl),
generational copying GC, live image loading
```

This division of labor is deliberately asymmetric compared to Bend's C backend:

- **What SBCL handles for free**: generational copying GC (bump-pointer nursery allocation), native closures, native `cons` lists, register allocation, machine-level instruction selection, and separate FASL compilation. `bend-emit-cl` emits zero-dependency Common Lisp with no custom C allocator, no reference-counting pass, and no closure-dispatch runtime to maintain.
- **What `bend-emit-cl` focuses on**: everything that disappears if you lower naively to Lisp — Bend's static types, pure evaluation discipline, QTT linearity (`is Type` vs `is Data`), proof erasure, intermediate-object elimination, and whole-image cross-module optimization.

It also defines a clean strategic boundary with Bend Native:

- **Bend Native (C / Metal / CUDA)** owns automatic fork-join parallelism, GPU offload, and deterministic memory without GC pauses.
- **`bend-emit-cl` (SBCL)** owns pure sequential, symbolic, parsing, state-machine, and protocol cores embedded natively in a Common Lisp image.

---

## 3. What makes `bend-emit-cl` distinctive

Most "compile functional language X to Lisp" tools stop at syntax translation and pay a steep runtime tax in boxed tuples, per-character string copies, closure allocations, and stack overflows. `bend-emit-cl` has had to solve real systems problems across 157 pure BendHub packages and 70+ production harness cores:

### 1. Direct compilation from checked `HTerm` ASTs
`bend-emit-cl` runs Bend 2's own loader and checker (`Bend.book_load`, `Bend.book_valid`) and lowers the checked `HTerm` AST into a two-phase typed IR directly. Proof obligations and `Quant = None` parameters are erased by construction, and every constructor, projection, match, and call arrives with its reduced Bend type intact.

### 2. By-value semantics without wasted work
Bend 2's compiled lanes (JavaScript and native C) are strict and share the `2^48 - 1` immediate `Nat` cap; only the checker's normalizer is by-need. `bend-emit-cl` follows the compiled lanes cleanly with zero runtime thunks:
- every parameter is a plain value declared at its exact SBCL type, with no `make-bthunk` or `bforce` overhead in inner loops;
- `Bool.and`, `Bool.or`, and `Bool.pick` compile directly to short-circuiting Lisp conditionals (`and`, `or`, `if`);
- the value-phase **sink pass** (`src/pass/sink.ts`) puts a small helper def's body at its call site with computed arguments placed at their single read, so Bend's idiomatic `match`-on-`Bool` helper functions evaluate only the taken branch and turn recursive guards into tail loops.

### 3. Product & sum unboxing (`cl:values`), niche ADTs, and linear cell reuse
Pure functional code in Bend frequently threads state as pairs (`Sigma`), small single-constructor records (`W64`, `V4`, `V64`, `S4`, parser states), or state-machine sum types. Heap-allocating a `defstruct` per byte kills throughput.

- **Product unboxing (`src/pass/products.ts`)** splits `Sigma` pairs and single-constructor `is Data` records — including nested products and pass-through calls — into SBCL multiple values (`cl:values`) and unboxed parameters. On a 16.7 MB hashing benchmark (`bend-kit-hash`), this dropped `fnv1a64` from **232 ms / 2,147 MB** to **65.3 ms / 0 MB**, and `siphash13` from **164 ms / 906 MB** to **15.9 ms / 0 MB**.
- **Sum-state splitting (`src/pass/sums.ts`)** turns loop states of sum types into a tag plus typed field slots in registers (cutting JSON `parse.bytes` allocation from **35.4 MB to 16.8 MB**).
- **Coalton-inspired ADT representations** unbox `Base`'s `Maybe<T>` `Some` payloads with zero allocation (cutting regex 20,000-case allocation by **182.7 MB**), lower fieldless enums to fixnums `0..K-1`, and seal structs with `sb-ext:freeze-type` and `define-load-time-global` singletons.
- **Linear cell reuse (`src/pass/reuse.ts`)** uses Bend's `is Type` linearity (where a value is guaranteed unshared) to overwrite a disassembled record's slots in place instead of allocating a fresh struct — cutting JSON round-trip allocation from **289 MB to 148 MB** — while **record rebuild elimination (`src/pass/rebuild.ts`)** removes redundant take-apart-and-rebuild allocations.

### 4. Zero-copy immutable strings and cross-call cursors
Strings unify flat `(simple-array character (*))`, $O(1)$ slice cursors (`bstr-slice`), retention-bounded copy-out (`bstr-store`), and binary ropes (`bstr-cat`, $\ge 64$ chars) with bounded lock-free flattening. On top of that:
- machine-phase string loops (`src/pass/loops.ts`) turn character-prepending loops and right-recursive builders into reverse/forward buffer writes (cutting JSON `to_string` + flatten from **15.6 ms to 1.9 ms**);
- the value-phase **cursor pass** (`src/pass/cursor.ts`) turns string walkers into fixnum index loops and carries `(base, index, end)` cursors across helper calls without materializing slices.

Combined with dense `U32` lookup tables and per-round inlining, a pure, proved Bend regular-expression engine compiled through `bend-emit-cl` matches or outperforms `cl-ppcre` on multiple patterns across a 1 MB session JSON corpus.

### 5. Many proved cores in one image — with compiler-grade verification
Real systems are not single files. `--image <manifest> <outdir>` analyzes all modules of an image together (enabling cross-module product/sum/cursor twins, helper sinking, and inlining) while emitting one `.lisp` file and package per module, a `Base` file (optionally trimmed with `--prune-base`), a shared `runtime.lisp`, and `NAMES.json`.

Every emitted def is one `defbend` form carrying its Bend origin (`(:from "<def>" "<module>:<line>")` + `<stem>.map.json`), `--report` prints why each optimization pass applied or declined per candidate, `--debug` switches to `(safety 3) (debug 2)` with `src/backtrace.ts` translating SBCL frames back to Bend, and the verification suite combines Bend-native-vs-SBCL differential fuzzing with greedy input/template shrinking. Across a sweep of **157 pure BendHub packages (584 units)**, **559** units compiled cleanly with zero warnings (1 style warning, 0 errors), and **113,307** value-compared cases across 549 units matched Bend's native build with **0 differences**.

---

## 4. Why SBCL and not Chez Scheme?

Anyone familiar with functional language compilers immediately asks this question — and rightly so.

**Idris 2** shares Bend 2's exact theoretical foundation (QTT with 0/1/$\omega$ erasure) and chose **Chez Scheme** as its default native backend. **Racket** rebuilt its entire compiler and runtime on top of Chez Scheme. Kent Dybvig's Nanopass compiler and `cp0` partial evaluator are among the finest pieces of compiler engineering ever written.

So this is not a dismissal of Chez Scheme. In fact, there are several areas where Chez Scheme would make `bend-emit-cl` dramatically simpler to build:

### Where Chez Scheme genuinely wins

1. **Universal Proper Tail Calls and segmented stacks.** R6RS mandates proper tail calls everywhere — across functions, closures, and modules — and Chez runs on heap-allocated segmented stacks that grow on demand. Targeting Chez would let you delete most of `bend-emit-cl`'s Tarjan SCC tail-loop machinery (`tail-loop` / `merge.ts`), its `tails.ts` `ftype` widening, and its heap-frame / forward-cell loop lowering (`loops.ts`).
2. **Explicit monomorphic primitives instead of fragile type inference.** SBCL's Python compiler is extraordinarily powerful when it knows exact types, but if a single `(car ...)` or untyped struct slot read slips to `T`, SBCL silently degrades to a generic `GENERIC-+` full call. Chez Scheme gives you explicit monomorphic operations (`fx+`, `fxlogand`, `vector-ref`, sealed record accessors) at `(optimize-level 3)`: because Bend 2 already proved every type statically, emitting `fx+` guarantees a single machine instruction with zero silent fallbacks.
3. **Compile speed and `cp0`.** Chez's `cp0` automatically performs constant folding, copy propagation, dead-code elimination, and known-closure β-reduction at blistering compile speed, without hitting SBCL's compile-time heap cliffs on huge generated tables (large-body compile policies, inline expansion budgets).
4. **First-class continuations, built-in engines, and tiny footprint.** Chez ships `call/1cc` and `make-engine` (deterministic fuel-metered preemption), compiles to tiny `.so` artifacts, and boots in ~10 ms rather than carrying a ~50 MB core image.

If your sole goal were shipping a tiny, standalone CLI compiler for pure Bend 2 programs (the Idris 2 use case), Chez Scheme would be a compelling — arguably cleaner — target.

### Why `bend-emit-cl` chooses SBCL anyway

Four concrete engineering realities tip the balance decisively toward SBCL for Bend 2 cores living inside a real system:

#### 1. Closeness to machine types matches Bend 2's exact primitives
Bend 2's primitive numeric types are **`Nat` (48-bit unsigned)**, **`U32` (32-bit modular unsigned)**, and **`F32` (IEEE-754 single-precision float)**. Those three happen to sit squarely on SBCL's hardware strengths and Chez Scheme's blind spots:

- **Unboxed immediate `F32` vs boxed `double-float`**: On 64-bit SBCL, `single-float` is an *immediate tagged value* — 32 IEEE float bits packed directly into the 64-bit tagged word. Storing an `F32` in a generic `List`, `tuple`, or struct allocates **zero bytes** on the heap, and arithmetic runs in native 32-bit float registers. Chez Scheme has no native `single-float` type: all `flonum`s are 64-bit `double-float` (heap-boxed across boundaries), so matching Bend 2's exact `F32` rounding requires extra conversion through 4-byte `bytevector`s or bit operations.
- **Modular `U32` multiplication vs 61-bit fixnum overflow**: On 64-bit Chez Scheme, fixnums are 61-bit signed (max $2^{60}-1$). Multiplying two `U32` values produces up to $2^{64}-1$, which overflows `fx*` and falls back to heap-allocated **bignums** under generic `*`. On 64-bit SBCL, `(logand #xffffffff (* (the (unsigned-byte 32) a) (the (unsigned-byte 32) b)))` uses SBCL's unboxed `(unsigned-byte 64)` registers and modular arithmetic VOPs to compile straight into raw hardware `MUL` + mask instructions with **zero heap allocation**. For Bend's `U32`-heavy hashing (`fnv1a64`, `xxh64`, `siphash13`) and cryptography packages, that gap is fundamental.
- **Low-level runtime controls**: SBCL exposes multi-value register returns (passing 8 `U32` leaves across non-inlined calls at 0 bytes allocated), `sb-vm:with-arena` (`--arena`), slot-level `sb-ext:compare-and-swap`, native disassembly, and `sb-ext:compiler-note` diagnostics that pinpoint exact boxing and generic-call sites.

#### 2. The live image — specifically "Park and Continue", not ad-hoc monkey-patching
It is worth separating two things that are often lumped together under "live Lisp image":

- **Everyday extensibility and hot-reload**: You do *not* need unconstrained `defun` monkey-patching to get a flexible system. In fact, a structured component model like **Cordis** (with Bend-proved activation and undo laws) is strictly cleaner than raw `defun` redefinition, because unloading a component deterministically tears down its hooks, subscriptions, and threads rather than leaving orphaned side effects behind.
- **Fault parking and restarts ("Fix and Continue")**: This is what a plugin architecture alone cannot give you. When a long-running turn hits an unexpected provider error, malformed stream delta, or edge-case bug mid-flight, a conventional exception unwinds the entire stack and destroys the in-flight computation. In Common Lisp, the **Condition System** (`handler-bind`, `restart-case`, `invoke-restart`) lets a failing task *park right on its live stack*, inspect local frames, hot-reload a fixed component or pick a restart, and **resume from the exact point of failure without redoing prior work**.

Crucially, this isn't just a language feature you can sketch with `call/cc` in an afternoon — in Common Lisp it is a **standardized protocol respected across the entire runtime and library ecosystem** (`cl-https`, `pure-tls`, `cl-scope`, SLY/SLIME in Emacs). In Chez Scheme, R6RS libraries optimize around immutable bindings, there is no ecosystem-wide restart protocol, and much of the systems/networking stack would have to be built over C FFI (where blocking C calls also blunt `call/cc` and `make-engine`).

#### 3. The hard middle-end work doesn't disappear on Chez
Switching to Chez Scheme eliminates tail-loop and stack-frame plumbing, but Chez's `cp0` still knows nothing about Bend 2's domain semantics:
- it cannot sink Bend's `match`-on-`Bool` helper arguments safely to their single read (`sink`);
- it cannot exploit Bend's `is Type` linearity for in-place cell reuse (`reuse`);
- it cannot unbox multi-field `is Data` records and sum-typed loop states across pass-through calls (`products`, `sums`);
- it cannot derive cross-call zero-copy string cursors or forward/reverse string buffers (`cursor`, `loops`).

Those Bend-specific optimizations are where the 3× to 10× speedups and gigabyte-to-zero allocation drops actually come from.

#### 4. A clean separation in the IR
Because `bend-emit-cl` separates its **value-phase Bend-semantic passes** (`rebuild`, `merge`, `sink`, `products`, `cursor`, `sums`) from **SBCL-specific machine lowering and printing**, SBCL remains the primary native backend for live-image systems and hardware-close numeric cores, while the middle-end stays clean enough that a thin Chez Scheme code generator could sit beside it if lightweight standalone binaries ever become a goal.

---

## 5. The deeper bet: simplicity, quality of life, and expressive power in both directions

Stepping back from individual passes and benchmarks, there is a broader programming-language thesis behind pairing Bend 2 with SBCL.

A great language environment wants three things at once:
- **Quality of life** (fast iteration, transparent diagnostics, safe recovery);
- **Simplicity** (small core semantics, legible code, low cognitive overhead);
- **Expressive power**.

What is often missed is that **expressive power is not just about going *up* in abstraction — it is also about going *down* to the concrete**: memory layout, unboxing, allocation discipline, GC/arena control, register representation, VOPs, and hardware optimization such as SIMD.

Single languages almost always break when forced to carry all of this in one syntax:

- **Rust** chases safety plus *going concrete* inside one language and pays with lifetimes, borrow-checker puzzles, trait-solver complexity, and proc macros — sacrificing simplicity.
- **Haskell, Idris, and Lean** go *up* in abstraction and proofs, then struggle to go *down* without crossing an opaque C FFI wall.
- **C and Zig** stay relatively simple and go *down* cleanly, but give up formal proofs, high-level metaprogramming, and live-image quality of life.
- **Common Lisp (SBCL)** is unusual because it spans **both** directions of expressive power — unmatched metaprogramming going *up* and near-C control going *down* (unboxed modular arithmetic, immediate `single-float`, specialized arrays, arenas, `defknown`/VOPs, live `disassemble`) — yet lacks static verification and simplicity at the language boundary.

Combining **Bend 2 + `bend-emit-cl` + SBCL** resolves that tension by splitting the roles at the *language* level while keeping unity at the *runtime* level:

| Property | Where it lives | Why it works here |
|---|---|---|
| **Simplicity & proofs** | **Bend 2** | Small, total, explicit language with no macros, no traits, and no lifetime annotations. Verbose for a human typing by hand — nearly free for a coding agent — while remaining transparent to read and kernel-checked for every input. |
| **Expressive power (going *up*)** | **Common Lisp / SBCL** | Macros, DSLs, Cordis components, Conditions & Restarts, and live REPL inspection — kept outside the proved cores so metaprogramming never obscures proofs. |
| **Expressive power (going *down*)** | **`bend-emit-cl` + SBCL** | Bend's static types and linearity (`is Type` vs `is Data`) grant semantic permission to unbox and mutate in place without polluting Bend syntax with lifetimes; `bend-emit-cl` lowers those facts to SBCL, which reaches down to native registers, arenas, specialized vectors, and VOPs. |
| **Quality of life** | **One shared runtime** | Unlike Python + C or TypeScript + Rust, compiled Bend 2 *is* SBCL — one heap, one GC, one calling convention, one debugger, with `--report`, `compiler-note`, and `backtrace.ts` closing the feedback loop back to Bend source. |

### Keeping Bend simple even when going all the way down

In an agent-assisted workflow, this split also suggests a disciplined two-tier approach to hardware-level optimization:

1. **Automatic concrete lowering with machine-readable feedback.** Most code stays pure, simple Bend. `bend-emit-cl` lowers Bend's types and linearity automatically (`products`, `sums`, `reuse`, `cursor`, `loops`, `--arena`), while `--report`, SBCL's `compiler-note`, and `disassemble` tell both humans and agents *exactly* whether a hot loop actually went concrete.
2. **Concrete SBCL kernels verified against Bend specifications.** For the small fraction of hot paths where hardware layout truly dominates — single-word `W64` arithmetic, compact byte buffers, custom SBCL VOPs, or SIMD over contiguous flat arrays — there is no need to bloat Bend with pointer syntax or lifetime annotations. The concrete kernel can live in SBCL and be differentially tested (`conformance.ts`) against the simple Bend reference implementation as its executable specification.

In the age of coding agents, Bend's lack of metaprogramming flips from a liability into an asset: agents absorb the verbosity, the kernel guarantees correctness, and SBCL supplies both the upward metaprogramming shell and the downward path to the hardware — inside a single runtime.

---

## 6. Summary

`bend-emit-cl` is not a Scheme-vs-Lisp aesthetic preference and not a quick transpiler. It is an optimizing compiler built for a specific, demanding architecture:

- **Bend 2** proves the core decisions for every input and erases the proofs.
- **`bend-emit-cl`** turns QTT types, linearity, strictness, and string/record structure into zero-dependency, statically typed Common Lisp.
- **SBCL** compiles those cores to native machine code with immediate `F32`, unboxed modular `U32`/`U64` arithmetic, and a generational GC — and lets dozens of them live natively inside a single inspectable, restartable image.

**Proved in Bend 2. Run natively in the SBCL image.**
