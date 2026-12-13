# Ideas Borrowed from Other Languages

`bend-emit-cl` sits at an unusual intersection: compiling a pure, dependently typed, QTT-linear functional language onto SBCL's native Lisp runtime. Several of its most effective design choices — and several dead ends avoided early — came from systematically testing ideas from **Coalton**, **Jai**, and **Goose** against real Bend workloads.

---

## 1. Coalton: Static Compiler Techniques on Top of SBCL

[Coalton](https://coalton-lang.github.io/) is a statically typed functional language embedded in Common Lisp. Its central compiler insight (articulated by Robert Smith) applies directly to `bend-emit-cl`: **a static frontend has far more freedom to optimize before handing code to SBCL than standard open-world Common Lisp does**, because closed ADTs, sealed structs, and static types remove dynamic dispatch and boxing overhead.

### Why we did not compile Bend 2 to Coalton

Instead of targeting `Bend -> Coalton -> CL -> SBCL`, we treated Coalton as a reference checklist of static optimizations and built the winners directly into `bend-emit-cl`. Targeting Coalton directly was rejected for five reasons:

1. **Dependent types vs. Hindley-Milner**: Bend 2 erases dependent types via QTT (`Quant = None`); branch-dependent return types fail HM inference unless wrapped in unchecked escape hatches.
2. **No `is Type` linear cell reuse**: Coalton ADTs are immutable/shared, losing in-place record reuse (`src/pass/reuse.ts`).
3. **No `cl:values` multi-value unboxing**: Coalton functions return single values and wrap curried functions in `FUNCTION-ENTRY` objects, whereas `bend-emit-cl`'s `products`, `sums`, and `cursor` passes rely on SBCL multiple values for 0-byte allocation.
4. **No Bend-specific control-flow passes**: `loops` (heap frames, forward list cells, string buffers), `sink`, and `tails` (CPS `ftype` widening) are specific to Bend's semantics and runtime.
5. **Compile-time overhead**: running Coalton's type checker over ~38,000 generated functions in a host application's 81-module image would duplicate frontend checking Bend 2 already completed.

### Step 0 census across a host image, benchmarks, and BendHub

Before writing any code, a past survey script (`tools/coalton-step0.ts`, since removed) surveyed the post-pass Value IR across a host application's 81-module image, all 6 local benchmarks, and 158 pure BendHub packages (549 valid units, 616 non-`spec` files):

| Target | Live defs | Live HOF calls (`Apply`) | Poly calls (`concrete`) | `Some` Makes (`concrete` / `any`) | Fieldless Enum Matches | Param ADT Makes |
|---|---:|---:|---:|---:|---:|---:|
| `image` (81 mods) | 19,051 | 43 (39) | 342 (84) | 1,255 / 17 | 165 | 17 |
| `regex` | 5,308 | 0 (0) | 21 (13) | 80 / 3 | 2 | 0 |
| `markdown` | 11,137 | 5 (2) | 21 (16) | 2,175 / 1 | 12 | 0 |
| `json` / `csv` / `hash` / `crypto` | 1,288 | 0 (0) | 11 (10) | 14 / 0 | 2 | 3 |
| `bendhub-lib` (616 files) | 51,794 | 342 (1,197) | 2,358 (691) | 4,603 / 55 | 396 | 3,284 |

*(Nested `Maybe<Maybe<...>>` appeared 0 times in `image` and all 6 benchmarks, and only 3 times across 718 BendHub files.)*

### What landed from Coalton

1. **Niche `Maybe<T>` representation (unboxed `Some`)**:
   - `None` stays a frozen empty `defstruct` singleton `+none+`. Whenever static IR type `T` cannot inhabit `none` or `$some-box`, `Some{x}` emits `x` directly (**0 bytes allocated**); nested `Maybe` and `any` wrap `none`/`$some-box` in an internal frozen `$some-box`. `(deftype bend-some () '(not none))` and inline helpers preserve host compatibility.
   - **Measured result**: eliminated **182.7 MB** (`-14.6%`) on `regex` 20,000 short cases (wall time `-7.4%`, 280.8 -> 259.9 ms) and **96.6 MB** (`-14.4%`) on 5,000 medium cases (`-6.5%`), while shrinking whole-image FASLs by **359 KB (`-1.18%`)** with zero new compiler notes.
2. **Fieldless sums as fixnums (`0 .. K-1`)**:
   - All pure fieldless ADTs lower to immediate fixnums `0 .. K-1` in declaration order (71 ADTs in the host image), testing `(eql x <k>)` and declaring `:type <adt>` slots with default `0`, while keeping `+<ctor>+`, `<ctor>-p`, `make-<ctor>`, and `(deftype <ctor> () '(eql <k>))` for host code.
3. **Struct sealing (`sb-ext:freeze-type`) & load-time globals (`sb-ext:define-load-time-global`)**:
   - Every emitted `defstruct` and runtime struct is sealed with `sb-ext:freeze-type` (including under `--debug` so debug builds keep identical layout/checks). Nullary singletons and runtime constants use typed `define-load-time-global` (not `defglobal`, which evaluates at compile time before the file's structs exist).
   - **Combined result (fixnum enums + sealing + load-time globals)**: whole-image FASL size dropped by **1.91 MB (`-6.36%`)**, SBCL build time improved across every round, `toml parse` dropped from **8.50 ms to 6.61 ms (`0.78x`)**, `regex` 20k short dropped to **255.5 ms**, and `wire` dropped from 0.56 to 0.50 ms.

### What was counted and deferred from Coalton

- **Monomorphization & HOF specialization (`mono.ts`)**: re-counted after `Maybe<T>` niche and sealing landed. In `image`, remaining HOF sites (`seq`, `wf.then`) are `:inline` wrappers where SBCL already sees the lambda and `funcall` together, and the 6 benchmarks have 0–5 live HOF calls. Concrete polymorphic calls are concentrated in untimed BendHub libraries (`gralha-text-scan:choose`, `Pair.fst`/`snd`, `stelliferous:bind_pair`). Deferred until a real timed workload needs it.
- **Parameterized `defstruct` layouts**: 0–17 Makes in `image` and benchmarks; only heavy in ML/tensor BendHub packages (`stelliferous`, `bendtorch`), and SBCL already stores immediate `F32`/`U32`/`Nat` unboxed inside `t` slots.
- **1-field `:transparent` wrappers & `<= 62b` bit-packing**: rare across both `image` and BendHub (`16` wrapper types / `15` packable types across 616 files, `0` in local benchmarks).

---

## 2. Jai: Temporary Storage (Bulk-Reset Arenas)

Jai's *temporary storage* pattern allocates per-frame scratch data in a bump allocator and resets the whole buffer at once at frame end. Mapped onto `bend-emit-cl`, a "frame" is one public core call and the bump allocator is an SBCL arena (`sb-vm:new-arena`, exposed as `--arena`).

- **What carried over**: Bend's purity guarantees heap arguments never gain pointers into an arena (once cell reuse is off), so only the return value needs copying out (`arena-out`).
- **What measurements taught us**: once thunks were eliminated, SBCL's generational nursery already discards short-lived garbage at ~0 extra GC cost, and a 4x larger nursery outperformed `--arena` on every measured benchmark (14–21% faster on encoders vs. 6–8% for arenas, while recursive results are 2.4–2.8x slower in arenas). `--arena` therefore remains an explicit opt-in flag rather than an automatic pass. See [Memory Model & Arenas](memory.md) for the complete analysis and steady-state numbers.

---

## 3. Goose: Data Stacks, Flat Values, and Building in Place

Goose avoids a general GC heap by placing values on data stacks, embedding nested data inline inside flat buffers linked by narrow relative offsets, and building results directly in caller-supplied memory (destination-passing style, DPS).

### Why the whole Goose model does not transfer to Bend + SBCL

1. **Shared `is Data` subtrees**: inline flat layout requires single ownership; Bend's `is Data` values share subtrees freely, so inlining duplicates shared graphs.
2. **No lifetime rejection**: Goose rejects programs whose lifetimes cannot be proven statically; Bend accepts arbitrary pure total programs.
3. **SBCL object model**: narrow relative offsets turn every field load into array indexing + decoding, and passing a subtree requires passing `(buffer, offset)` — reintroducing the very pairs the emitter eliminates.
4. **Whole-buffer retention**: a GC frees a flat buffer whole or not at all; one escaping value pins the entire buffer.
5. **Small target share**: once thunks and string copies were fixed, user ADT allocations were only 0.3% of CSV and 0.6% of Markdown (and in JSON, 20% came from a single `is Type` record, `W`).

### Which Goose ideas *did* transfer (and won big)

| Goose concept | `bend-emit-cl` realization | Measured impact |
|---|---|---|
| Destination-passing style (build in caller's cell) | Linear `is Type` cell reuse (`src/pass/reuse.ts`, `Fill` + `$r` twins) | JSON round-trip allocation 289 -> 148 MB |
| Build in place into a flat buffer | Reverse & forward string buffer loops (`toBuilder`, `buffer-loop`) | JSON `to_string` + flatten 15.6 -> 1.9 ms; Markdown runs in 1 MiB stack |
| Unboxed composite values | Product unboxing (`products.ts`), sum-state splitting (`sums.ts`), string cursors (`cursor.ts`) via `cl:values` | `fnv1a64` 2,147 -> 0 MB; JSON `parse.bytes` 35.4 -> 16.8 MB |
| Destination-passing recursion (TRMC) | Forward-linked `List` cell loops (`collect-loop`) | Poly1305 (1 MiB) 290 -> 105.5 ms, 2,096 -> 785 MB |

### Flat-tree SIMD fold experiment

Inspired by Goose-style flat layouts, we ran a standalone microbenchmark on ARM64 SBCL 2.6.9 using `sb-simd-neon` (`u32.4-aref`, `u32.4-shiftr`, `u32.4-horizontal+`) to sum a 524,288-leaf `U32` tree (1,048,575 mixed words):

| Timed work (524,288 leaves, median ms) | ms |
|---|---:|
| Struct tree, recursive `U32` sum | 1.995 |
| Flat tree, recursive traversal via child offsets | 1.910 |
| Flat mixed words, scalar mask scan | 0.629 |
| Flat mixed words, NEON mask scan | 0.127 |
| Payload-only array, NEON scan | 0.042 |
| **Existing struct tree -> pack flat array -> NEON sum** | **4.016** |
| **Existing struct tree -> pack payload array -> NEON sum** | **2.019** |
| Build struct tree and fold | 14.634 |
| Hand-written direct flat builder + NEON scan | 5.676 |

**Conclusions**:
- **SIMD over prebuilt flat data is fast (~5x over scalar scan), but packing an existing struct tree erases the win** (4.02 ms vs. 1.99 ms).
- **Flattening does not change algebraic requirements**: ignoring topology is valid only for associative, commutative reductions (like modular `U32` sum — *not* `F32` addition, which is non-associative, and *not* arbitrary structural folds). Also, Bend's `U32` is full 32-bit (not 24-bit), so tag-bit packing (`x << 1`) loses the high bit.
- **Verdict**: SIMD is a candidate for local numeric array loops or explicit SBCL kernels differentially verified against Bend, not a reason to redesign ADT layouts globally.

---

## 4. Cross-Cutting Engineering Lessons

1. **Measure allocation by kind before choosing an optimization.** Every time, the census pointed elsewhere than intuition predicted: thunks came from `Bool.pick`, JSON's bytes came from tuples and one `is Type` record, Markdown's bytes came from two runtime string copies (removing them dropped 2,354 -> 596 MB and 300 -> 112 ms), and regex's trie allocation came from `Some` wrappers (fixed by Coalton's niche `Maybe<T>`).
2. **Every in-place rewrite surfaced a subtle bug that unit tests missed.** Each was caught by independent review:
   - CSE (`hold`) once merged two identical `is Type` record or `Array` allocations into one mutable object;
   - `arena-out` copying a shared DAG subtree per reference expanded exponentially until deduplicated with an `EQ` table;
   - `bsb-done` joining a string buffer onto a short slice of a large string pinned the large string until wrapped in `bstr-store`.
3. **Judge correctness by the language specification, never by a single corpus.** Concurrency bugs (such as racing `bstr-flatten` cache writes) must be fixed even if the primary host happens not to trigger them.
4. **Know SBCL's exact compilation rules (2.6.10, ARM64):**
   - `(declaim (optimize ...))` applies only to the file containing it.
   - Integers wider than 62 bits box to bignums across any non-inlined call.
   - At `safety 1`, any return-type check after a tail call destroys tail-call optimization (solved by `tails.ts`).
   - `ftype` checks arguments on entry but does not constrain loop-slot reassignments (solved by `defbend` parameter/slot declarations and `readTy`).
