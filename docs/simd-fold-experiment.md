# SIMD tree-fold experiment

A standalone microbenchmark tests the scan at the center of the proposed flat-tree SIMD optimization.
It does not change the emitter or establish a speedup for a compiled Bend package.

**Attention Conservation Notice**

For: bend-emit-cl maintainers evaluating flat layouts and SIMD.

What: U32 tree sum on ARM64 SBCL, including layout-conversion costs.

Action: Review the semantic restrictions before considering a compiler pass.

Skip if: You only need the result: prebuilt scans win; packing an existing tree can erase the gain.

## Conclusion for bend-emit-cl

**SIMD is a candidate for local, workload-specific optimization, not a reason to redesign every algebraic data type (ADT).**
This experiment establishes a fast scan over prebuilt flat storage, not a speedup for an actual compiled Bend package.
Existing numeric arrays may offer useful opportunities without changing tree representation at all.

### What SIMD speeds up

SIMD means single instruction, multiple data: one CPU instruction applies the same operation to several values.
For example, multiplying `[10, 20, 30, 40]` by 3 can produce `[30, 60, 90, 120]` as a group rather than one element at a time.
This happens inside a CPU core; it does not require starting several threads.

Processing four values per instruction does not make an entire program four times faster.
Reading memory, preparing data and executing the rest of the program still take time.

### Flat storage does not remove computational dependencies

Three separate questions determine whether a tree fold can become a SIMD scan:

- **Storage:** can the implementation read values in batches without expensive gathering or conversion?
- **Semantics:** can it change traversal, grouping or operand order without changing the program's behavior?
- **Execution:** can it express the resulting operations with the available SIMD instructions?

For a U32 modular sum, `(10 + 20) + 30` and `10 + (20 + 30)` agree.
The fold can ignore tree shape and combine leaf values in batches.
For ordinary signed-integer subtraction, `(10 - 20) - 30` is -40, while `10 - (20 - 30)` is 20; removing tree shape changes the answer.

Depth-weighted calculations and other structural folds still need structural information even when their nodes occupy one array.
Floating-point addition also does not permit arbitrary regrouping, because rounding can change the result.
The detailed restrictions on arithmetic, sharing and delayed evaluation appear below.

### When the extra machinery can pay for itself

The data must be cheap to batch, the rewrite must preserve behavior, and the accelerated work must account for a meaningful share of total runtime.
Large, regular loops are better candidates than tiny calls, but there is no universal element-count threshold.
The target machine and actual workload determine the crossover.

If a conversion is necessary, compare the whole operation rather than the scan alone:

```text
conversion cost + all SIMD scans < all original folds
```

This comparison assumes the same logical input and the same required results.
It must also include any extra preparation or updates needed to keep the converted representation valid.
A retained conversion may pay across repeated uses of unchanged data, but it adds memory and lifetime costs; that case was not measured here.

Producing a suitable array directly can avoid the conversion step.
The hand-written flat builder demonstrates that possibility for this synthetic tree, not an automatic compiler transformation.

A local speedup also has a whole-program limit.
If a scan takes 5% of total runtime, even making that scan instantaneous can save at most 5% of the original time.
That percentage is an illustration, not a measurement of the tested packages.

### Candidate workloads are not measured package speedups

| Candidate | Why SIMD may help | What remains to establish |
|---|---|---|
| Bulk arithmetic, bitwise operations or modular sums over packed numeric arrays | Many elements undergo the same operation, with little layout preparation | A real hot loop, equivalent generated operations and an end-to-end gain |
| Several reductions over unchanged flat data | Multiple uses may amortize one conversion | Conversion, retention and all consumers must cost less together |
| A producer that writes suitable flat storage directly | No intermediate object tree needs packing | A correct producer rewrite that preserves the behavior required by its consumers |
| Searching long text spans for quotes, commas or other candidate characters | Several characters can be compared together | Character representation, parser state and the full parsing cost |

Finding delimiter candidates is not the same as parsing JSON or CSV: whether a delimiter counts can depend on quoting, escapes and earlier input.
These are possible investigation targets, not implemented optimizations or established gains for JSON, CSV or Markdown packages.

### What to take from the measurements

The roughly 5-fold gain compares scalar and SIMD scans of the same prebuilt mixed array.
The roughly 16-fold gap from object-tree recursion also includes changing representation and traversal; it is not a SIMD-only gain.
Packing an existing tree for one mixed-array scan loses overall in this experiment.

Earlier experiments in [memory-ideas.md](memory-ideas.md) found substantial gains from avoiding thunks, tuple allocations and repeated string copies.
SIMD does not remove those costs by itself.
Reducing unnecessary work and accelerating the remaining bulk operations are complementary.

The useful trigger is a real package with a substantial, batchable hot loop and an equivalent SIMD implementation that wins after preparation costs.
A fast synthetic kernel alone does not justify a compiler-wide layout change.
No automatic vectorization, map/fold fusion or production ADT-layout change is implemented by this experiment.

## Result

On SBCL 2.6.9, Apple M3 Max, NEON speeds up a sum over prebuilt flat storage.
Keeping recursive topology traversal after flattening changes little in this benchmark.
Converting an existing struct tree before a single scan costs more than the original fold.

For 524,288 leaves (1,048,575 mixed words), median milliseconds per call:

| Timed work | ms |
|---|---:|
| Struct tree, recursive U32 sum | 1.99450 |
| Flat tree, recursive traversal through child offsets | 1.91000 |
| Flat mixed words, scalar branch scan | 0.97400 |
| Flat mixed words, scalar mask scan | 0.62850 |
| Flat mixed words, NEON mask scan | 0.12675 |
| Payload-only array, scalar scan | 0.42250 |
| Payload-only array, NEON scan | 0.04150 |
| Existing struct tree -> mixed array -> NEON sum | 4.01575 |
| Existing struct tree -> payload array -> NEON sum | 2.01850 |
| Build struct tree and fold | 14.63400 |
| Build flat tree directly and NEON scan | 5.67575 |

The mixed NEON scan is about 5 times faster than the scalar mask scan of the same array.
The roughly 16-fold difference from struct recursion also includes changing the traversal algorithm and representation.
The payload-only scan reads about half as many words and does no tag masking; this is not a measured universal doubling of memory bandwidth.

The direct flat builder avoids struct allocation, but it is a hand-written producer for a balanced synthetic tree.
It is not an automatic rewrite of arbitrary Bend constructors.
The payload-only case stores no topology and is not a complete split-stack tree implementation.

## Original run and reproducibility limits

This documentation-only addition does not include the experimental script `tools/simd-fold-experiment.lisp` or its raw output `tools/simd-fold-results.txt`.
The invocation below records how the experiment was run on ARM64 SBCL with `sb-simd`; it requires the experimental script and is not a runnable target provided by this checkout.

```sh
sbcl --dynamic-space-size 1024 --script tools/simd-fold-experiment.lisp
```

The script accepted `SIMD_FOLD_DISASSEMBLE=1` to append disassembly and `SIMD_FOLD_CHECK_ONLY=1` to omit timings.
The raw output was saved as `tools/simd-fold-results.txt`; the timings above are not portable expectations.

The benchmark uses depths 10, 16 and 19, seven samples, and reports each case's median.
Cases rotate order, and a full GC runs before each timed sample, not inside the timer.
Each sample repeats a call; GC that occurs during an allocating case remains included.
The reported workloads are warm/repeated, not cold-cache or sustained DRAM-bandwidth measurements.

Scalar and SIMD scans declare safety 0; recursive struct and flat-topology folds retain safety 1.
The NEON library's vector loads still emit bounds checks, visible in the saved disassembly.
Allocation counts come from `sb-ext:get-bytes-consed`; small allocation cases include allocator granularity.
All prebuilt scans measured zero allocation, but they still read memory and use the control stack.

## Correctness checks

The script compares 5,151 slices of a 100-word array, covering every valid start/end pair.
It checks both mixed-word and payload-only scans, including empty ranges, unaligned starts, tails and modular overflow.
It also checks full-width U32 payloads and subtree ranges in balanced and asymmetric trees.

The mixed format stores `Leaf(x)` as `x << 1` and `Node(relative-right-offset)` as `(offset << 1) | 1`.
A leaf must fit 31 bits; the arithmetic result is U32 modulo 2^32.
The payload-only format accepts all 32 payload bits.

## Corrections to the proposal

### Bend 2 arithmetic is not U24

`src/emit-cl.ts:88-113` emits U32 operations modulo 2^32.
Nat operations use checked arithmetic (`src/emit-cl.ts:150-158`), and F32 operations round to single precision (`src/emit-cl.ts:114-149`).
No U24 contract was found in the emitter, its tests or its docs.

Two concrete counterexamples:

- Packing U32 `#x80000000` with `x << 1` into one U32 word loses the high bit.
- Applying the proposal's final `#xffffff` mask changes the legal U32 sum `#x1000000` to zero.

### Flattening does not prove a fold can ignore topology

A leaf scan agrees with a tree fold only for an appropriate reduction algebra and the required leaf order.
U32 modular sum qualifies; F32 addition is not associative.
On this runtime, `((1.0f20 + -1.0f20) + 3.0f0)` gives 3, while the other grouping gives 0.

The two interleaved vector accumulators also change operand order.
An associative but noncommutative operator requires an order-preserving implementation, not this kernel.
Masking internal nodes to zero works for sum, not every operator: U32 min needs `#xffffffff`, and bitwise AND also needs all ones.

A mapped node must remain neutral: masking to zero and then applying `3*x+1` would make every internal node contribute 1.
Payload-only storage avoids that particular issue.
It does not prove that every scalar AST has an equivalent SIMD lowering.

A breadth-first array does not make every irregular tree a dense set of equal-depth sibling pairs.
Structural folds still need pairing/depth information, and pairwise-add instructions implement addition, not an arbitrary binary function.
This experiment does not implement that separate strategy.

### Ownership, evaluation and subtree bounds still matter

`docs/memory-ideas.md:38-44` distinguishes affine Type values from shareable Data values.
A Data graph with shared children cannot be replaced by a stream of distinct physical nodes without preserving logical occurrence counts.
Inlining every occurrence may expand the representation dramatically.

Pure functions can still diverge or signal; eager construction, mapping or scanning must respect the emitter's call-by-need behavior.
The current thunk implementation is at `src/emit-cl.ts:2373-2390`.
This experiment uses fully materialized finite trees only.

A preorder subtree is contiguous, but its end is not directly encoded by its root's right-child offset.
The caller must already know the end or derive it, possibly by traversal or added span metadata.
The benchmark supplies valid bounds; it does not establish constant-time arbitrary subtree slicing.

### NEON support exists, but the shown API is not portable as written

Installed SBCL NEWS, under 2.6.7, explicitly announces ARM64 SB-SIMD support and x86-64 AVX512 instruction support.
On the tested runtime, use `sb-simd-neon:make-u32.4`, `u32.4-aref`, `u32.4-shiftr` and `u32.4-horizontal+`.
The generic `sb-simd` package has no `make-u32.4`, and `u32.4-shift-right` was not found.

The saved disassembly contains vector loads, `USHR`, vector `AND`, vector `ADD`, and `ADDV`.
It also contains loop and bounds-check branches: the tag filter is branchless, not the whole kernel.
This gets real SIMD without a custom VOP or per-iteration allocation.

### Custom VOPs need separate correctness work

The proposed loops advance 4 or 8 words whenever `start < end`, without handling the remaining lane count.
For example, a one-word range still requests a full vector load.
The Lisp experiment instead stops its vector loop at a multiple of 8 and handles the tail scalarly.

A scan reads array contents, so compiler attributes must represent that dependency.
SBCL's own `elt` declaration uses `(read-only proper-sequence)` for folding (`src/compiler/fndb.lisp:626`).
Declaring an ordinary mutable array scan foldable/movable is not justified merely because the function does not write.

No-allocation alone is not evidence that pinning is unnecessary.
SBCL's own ARM64 `simd-nreverse8` wraps its inline VOP in `with-pinned-objects-in-registers` (`src/code/arm64-simd.lisp:99-103`).
The proposed custom VOPs were not compiled, benchmarked or GC-tested here; x86-64 was not tested either.

## What this leaves open

A compiler optimization still needs a real profitable workload, an exact eligibility rule, preserved evaluation semantics, and differential tests.
Existing U32 array loops offer a separate place to investigate SIMD without first changing ADT representation.
This experiment tests neither automatic map/fold fusion nor a production flat-tree representation.

This is a documentation-only record; no production SIMD pass or ADT representation change is included.
