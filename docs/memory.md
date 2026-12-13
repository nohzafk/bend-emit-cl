# Memory Model & Arenas (`--arena`)

This document consolidates `bend-emit-cl`'s memory-management model, what was measured on SBCL's generational garbage collector, how `--arena` works, when arenas can or cannot pay, and which allocation strategies were rejected.

---

## 1. Core Finding: Allocation Volume Dominates GC Mechanics

Across real Bend packages (`bend-kit-json`, `bend-kit-markdown`, `bend-kit-csv`, `bend-kit-regex`, and a host application's 81-module image) on ARM64 SBCL 2.6.9–2.6.10, one empirical rule decided almost every memory optimization:

> **The cost is the bytes a core allocates, not how they are freed.**

Measured on SBCL 2.6.10 (ARM64):
- **Allocating costs ~2–3 ns per object** on both the heap and an arena (the arena is actually 9–22% slower per allocation).
- **Nursery collection costs ~40 ns per object that is still live when a collection runs.** Short-lived garbage that dies before the nursery fills costs nothing extra on the heap.
- Therefore, an arena does not save "garbage" — it only saves copying objects that are young and still live when a nursery collection fires (a call's long-lived intermediates and fresh inputs).

Consequently:
- **Stopping allocation altogether** (product/sum unboxing via `cl:values`, cross-call string cursors, string buffers, niche `Maybe<T>`, linear `is Type` cell reuse, forward-linked list cells) lowers wall time on *every* run and beats any allocator trick.
- **A larger SBCL nursery** — `(setf (sb-ext:bytes-consed-between-gcs) ...)` at 4x default — is the first tuning lever when GC time shows up, improving measured encoders by **14–21%** with zero code changes.

---

## 2. What Bend's Types Prove About Ownership

Memory optimizations depend on knowing who else may hold a reference to a value. Bend 2's type system encodes this directly:

| Kind | Bend guarantee | Safe optimization |
|---|---|---|
| `is Type` record | Affine — never copied; a `Data` value cannot hold one | Overwrite slots in place once taken apart ([`src/pass/reuse.ts`](../src/pass/reuse.ts)) |
| `Array<T>` | Linearly threaded | Update slots in place (runtime `array-set` / `array-swap`) |
| `is Data` | Freely shareable (`+` parameters duplicate it) | Never mutate in place; unbox into `cl:values` instead |
| Unreturned constructor | Freshly built, not yet visible outside the loop | Forward-link `cons` cells (`collect-loop`) or write into a local buffer |

Because `@unsafe` definitions can bypass Bend's affine checks, `dup_check` rejects any non-Base `@unsafe` def that uses a non-`Data` value twice on a path, and cell reuse switches off if any reachable emitted def is `@unsafe`.

---

## 3. Arenas (`--arena`)

### Decision

- **`--arena` stays an opt-in manual flag.** It is off by default and the measured host image does not use it.
- **No automatic arena selection (`--arena=auto`).** Static types can soundly prove where an arena *cannot* pay, but where types admit one, the measured gain on thunk-free code is only **0–8%**, and a 4x larger nursery beats it on every measured workload without changing generated code or risking fatal arena overflow.

### What `--arena` does

With `--arena`, every public function whose parameter and result types are eligible (`arenaBar` in [`src/lower/arena.ts`](../src/lower/arena.ts)) runs its internal body inside an SBCL arena (`sb-vm:new-arena`):

- **Eligibility (`arenaBar`)**: accepts scalar types, strings, words, lists/arrays/records whose live fields are recursively eligible. Input arrays may hold scalars only (mutating an input pointer array could store an arena pointer into a heap object). Functions and opaque type variables keep the wrapper on the heap; the CLI prints every function kept on the heap and why.
- **Boundary behavior**: argument conversion (`host_in`) and result copy-out (`arena-out`) run outside the arena. If an arena is already active on the thread, a nested public call runs inside the existing arena.
- **Result copy (`arena-out`)**: copies every reachable arena-resident object in the result to the heap while leaving heap-resident parts (such as returned record arguments) untouched. Slices/ropes in the arena flatten during copy-out. An `EQ` hash table records copied arena objects so shared DAG subtrees are copied once rather than expanding exponentially. Returning a function value or thunk from an arena signals an error.
- **Pool & conditions**: arenas come from a thread-shared pool (default `*arena-size*` = 64 MB retained, `*arena-growth*` = 256 MB per extension freed after the call, `*arena-extensions*` = 255). On normal return, the arena is rewound and returned to the pool. On non-local exit (signalled condition), the arena is set aside unemptied because the condition and any `handler-bind`/debugger allocations live inside it; the host calls `arena-reclaim` once none are held.
- **Runtime switches**: `*use-arena*` (`nil` runs all calls on the heap), `*arena-check*` (runs a full GC and `sb-vm:c-find-heap->arena` before rewind — slow, for small tests only). On Lisps without SBCL arena support (no `:bend-arena` feature), `arena-call` is a plain call.
- **Interaction with reuse**: `--arena` disables cell reuse (`src/pass/reuse.ts`) for the whole unit/image so a heap record cannot be mutated to point into an arena. `bstr-flatten` always allocates a cached flat string on the heap (`sb-vm:without-arena`), never in the arena.

### What SBCL permits

- Entering an arena while one is already active terminates the process; the outermost arena owns the call.
- `sb-vm:without-arena` costs ~41 ns per round-trip (~20 allocations), so switching per object to build results on the heap is not viable; a single switch for a final flat string buffer is fine.
- Every GC scans every active arena up to its free pointer.
- On ARM64 SBCL, outgrowing an arena terminates the process.

### Guide: when an arena can pay

The following decision table summarizes when an arena is safe and potentially profitable (the rule an automatic pass would have used; check top-to-bottom):

| # | Condition | Outcome | Kind |
|---|---|---|---|
| 1 | Parameter or result holds a function or type variable | Declined | Correctness (enforced today) |
| 2 | Parameter holds a type mutated in place by cell reuse | Declined | Correctness |
| 3 | No loop and no recursion (bounded allocation) | Declined | Profit |
| 4 | Result holds a recursive type (`List`, tree) — result size can match allocation | Declined | Profit |
| 5 | Every loop allocation has a type the result can hold | Declined | Profit |
| 6 | Flat result (finite unfolding of scalars, strings, scalar arrays) + large input | Candidate | Profit (measure against larger nursery) |

The asymmetry of a wrong decision favors staying on the heap: wrongly skipping an arena gives normal heap performance; wrongly entering one pays 0.1–1 µs call overhead, slower allocation, result copy-out, 64 MB retained per thread, full-arena GC scans, and fatal OOM risk on ARM64.

Also note the cost of `arena-out`'s sharing table: copying 1,000,000 cons cells takes 1.8 ms without an `EQ` table and 39 ms with one. Even a table-free copy of a CSV parse tree would take ~9–10 ms against 5.6 ms on the heap — confirming rule 4 that large recursive results never pay in an arena.

---

## 4. Steady-State Measurements

Measured on Apple M3 Max, SBCL 2.6.10. One fresh process per cell; N rounds of prepare + call timed as a whole (3–10 s), two runs in opposite lane order (second within 6%). Cells show **ms per round / GC ms per round**:

- **heap**: `--arena` build with `*use-arena*` `nil` (record reuse off).
- **arena**: same build running inside an arena.
- **plain**: ordinary build (record reuse on).
- **4x / 16x nursery**: same as `heap`, with `sb-ext:bytes-consed-between-gcs` at 4x and 16x the default 205 MB.

| Workload | Result shape | heap | arena | plain | 4x nursery | 16x nursery |
|---|---|---:|---:|---:|---:|---:|
| CSV `encode` | flat | 18.80 / 3.55 | 17.34 / 0.85 | 16.72 / 1.43 | 16.15 / 0.78 | 15.95 / 0.18 |
| Markdown `to_html` | flat | 4.19 / 0.07 | 4.22 / 0.00 | 4.29 / 0.07 | 4.13 / 0.03 | 4.21 / 0.01 |
| JSON `encode.bytes` | flat | 21.34 / 5.54 | 20.01 / 3.14 | 17.83 / 3.27 | 16.77 / 1.32 | 16.06 / 0.37 |
| CSV `parse` | recursive | 7.36 / 0.30 | 20.74 / 1.97 | 7.39 / 0.31 | 7.08 / 0.07 | 7.42 / 0.03 |
| JSON `parse.bytes` | recursive | 11.93 / 0.99 | 28.40 / 3.41 | 11.65 / 0.80 | 11.04 / 0.14 | 11.25 / 0.05 |

Adding 200 MB of long-lived small objects on the heap kept every cell within 3% and changed no ordering.

Takeaways:
1. **Recursive results are 2.4–2.8x slower in an arena**, even in steady state.
2. **Flat results gain at most 6–8%** over the same build on the heap (0% on Markdown).
3. **A 4x nursery beats `--arena` in every row** (14% and 21% faster on the two encoders).
4. **Linear record reuse beats `--arena`** on JSON `encode.bytes` (17.83 ms plain vs. 20.01 ms arena).

*(Historical note: in earlier measurements on SBCL 2.6.9 when parameters were still thunked, arenas showed larger wins — e.g., Markdown 300 KB dropped from 317 ms to 171 ms when GC was 148 ms — because massive thunk chains stayed live across nursery collections. Eliminating thunks and redundant allocations made the heap faster than arenas ever were.)*

---

## 5. Arena Hazards

- **Fatal process exit on ARM64**: outgrowing `*arena-extensions*` or entering an arena while one is active kills the SBCL process.
- **Conditions & handlers**: any condition or object allocated by a `handler-bind` handler or debugger inside an arena call lives in that arena and must not survive `arena-reclaim` (allocate them inside `sb-vm:without-arena` if needed).
- **Pointer-checker hang**: `*arena-check*` checks `sb-vm:c-find-heap->arena` before rewind (it sees nothing after rewind), is too slow for benchmarks, and hangs in a host application's multithreaded harness (root cause unknown).
- **Heap-to-arena caches**: any side-effecting cache on a heap object (like caching a flattened `bstr-cat` rope) must switch out of the arena before allocating.

---

## 6. Rejected Memory Techniques

- **Stack allocation (`dynamic-extent`)**: evaluated early when thunks were 29–75% of allocation. 29% of CSV's and 51% of JSON's thunks survived across loop rounds, and `dynamic-extent` objects in tail position defeat tail-call optimization (causing stack overflows). Eliminating thunks and unboxing loop state with `cl:values` solved the underlying problem cleanly.
- **Nested / per-loop arenas**: SBCL forbids nested arenas, and in real parsers both garbage and surviving result nodes are allocated inside the same loop.
- **Per-object `without-arena` switching**: ~41 ns per switch (~20 allocations), far too expensive for building results element-by-element.
- **General flat-buffer / offset-based ADT layouts**: see [Ideas Borrowed from Other Languages](influences.md#3-goose-data-stacks-flat-values-and-building-in-place) for why Goose-style flat buffers and flat-tree SIMD folds were rejected as general ADT representations.
