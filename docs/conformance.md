# Verification, Differential Testing & Benchmarks

`bend-emit-cl` is verified by a layered test gate (`./test.sh`), seeded differential fuzzing against Bend 2's native compiler (`test/conformance.ts`), generated program templates (`variants.sh`), and ecosystem-wide sweeps over BendHub (`tools/hub/hub-sweep.py`).

---

## 1. Running the Verification Gate

```sh
# Full verification gate: style check, TypeScript typecheck, unit & SBCL runtime tests,
# Bend-vs-SBCL conformance across all fixtures, and fixed generated variants
./test.sh

# Control parallelism (default: half the cores, max 6)
JOBS=6 ./test.sh

# Unit & SBCL runtime tests only (45 s budget; 4 workers by default)
bun test/unit.ts
UNIT_JOBS=1 bun test/unit.ts

# Check one pass during development (30 s hard limit)
tools/check-pass.sh <pass> [<fixture> ...]

# TypeScript formatting & style check
bun tools/check-style.ts
```

`./test.sh` requires Bun, SBCL, `uv` (to run `pytest` on `tools/hub/hub-sweep.py`), and the pinned `bend` CLI matching `BEND_VERSION`. Pass `SKIP_CONFORMANCE=1 ./test.sh` only when running without `bend` installed (it notes the skip on its final line).

---

## 2. Differential Testing (`test/conformance.ts`)

### Why Bend's native build is the sole reference oracle

`test/conformance.ts` compares emitted Common Lisp against **Bend's native build (`bend <file> -o <bin>`)** on identical seeded random inputs.

- Both Bend's native build and `bend-emit-cl` are **strict** and share the same **`2^48 - 1` immediate `Nat` cap** — the exact semantics the emitter promises.
- Bend's checker normalizer (`bend <file>` on a value-returning `main`) is **not** used as an oracle: it represents `Nat` in unary (overflowing or hanging once values pass a few tens of thousands) and evaluates by need without a `Nat` cap, answering calls that neither Bend's own native build nor the Lisp can finish.
- To prevent Clang from constant-folding and dead-loop-eliminating literal test inputs inside `main`, the generated native driver reads an empty command-line seed at run time and masks every scalar leaf (including inside records and collections) through it. The driver rejects a missing or non-empty seed.

### Automatic bounds on round-counting arguments

Randomly generating `Nat` or `U32` inputs up to 255 or `2^32` quickly hits `2^N` step counts when a parameter is a loop bound or exponent. In addition to explicit fixture directives:

- `# conformance: nat-max <N> [<def> ...]`
- `# conformance: u32-max <N> [<def> ...]`
- `# conformance: skip <def> ... -- <why>`

`describe()` automatically infers two argument caps (without affecting emitted Lisp):

1. **Counting `Nat` (`<= 12`)**: a `Nat` parameter matched as `0n` / `1n+p` whose predecessor flows back to a counting parameter (directly or through forwarding). Reported as `counts rounds, Nat at most 12: f(n), ...`.
2. **Size `U32` (`<= 4096`)**: a `U32` parameter converted via `U32.to_nat` (with only arithmetic before/after, e.g. `U32.to_nat(k >> 4n)`) and passed to a counting parameter or forwarded to a size parameter. Reported as `sizes, U32 at most 4096: f(k), ...`.
3. **Struct and tuple fields (up to 3 levels deep)**: the same marks propagate onto destructured fields of records, tuples, and multi-constructor ADTs (reported as `f(a.nd)` or `f(p.1)`), excluding list/array/string elements.

A per-function `nat-max` or `u32-max` directive overrides the automatic cap for that def; a file-wide directive does not.

### Execution strategy, budgets, and retries

1. **Granularity**: the whole file is built and run once. If that fails, each function is built and run alone; cases of a function that fails alone are queried individually as single-case witnesses. Drivers split across Bend's native arity limit still count answers from successful parts.
2. **Timeouts & `--budget`**: default limits are 120 s per build (`--timeout S`), 10 s for the whole file, 10 s per function (`--fn-timeout S`), and 5 s per single case (successful runs finish in under 3 s). `--budget S` caps total native time spent on a file (default 300 s in `hub-sweep.py --run`), skipping remaining native queries once exceeded and comparing all answers already collected.
3. **Parallelism & wait caps**: native witnesses and timing runs can run in parallel (`--case-jobs N`; `1` for serial). After **two waits** on a function (whole-function runs, witnesses, or timing runs), native queries stop for that function (`NOT ASKED`, counted as not run); Lisp runs are sequential and likewise stop asking new cases for a function after two waits. Wait caps never excuse a mismatch.
4. **Build failures vs. harness faults**: a native build failure marks the function `NOT BUILT` without failing the suite. However, if `bend` rejects a generated driver with `SOME PROOFS FAIL`, the tool itself produced invalid Bend and fails immediately as `HARNESS FAULT`.

### Outcome classification

| Bend's native build | Emitted Lisp | Counted as |
|---|---|---|
| a value | the same value | **equal** |
| a value | another value | **`DIFF`** — fails (unless `NOT A CHARACTER`) |
| anything | a non-limit error | **fails** (even if native did not run) |
| a value | a limit | **fails**: `LIMIT WHERE BEND'S NATIVE BUILD ANSWERS` |
| no value | a limit | **`LIMIT`** — listed and counted, no failure |
| no value | a value | **not run** |

- **Limits**: `Nat` cap (`2^48 - 1`), control stack, heap (e.g., huge `Array`), or case timeout.
- **Evidence-backed timeout retry**: a Lisp timeout where native returned a value fails unless a single retry agrees with native. The retry runs only when 8x the measured native CPU runtime (without build time, or the single-case limit if native timed out) exceeds both the normal Lisp case limit and 2 s, using `min(60 s, 8 * native_cpu_time)`.
- **`NOT A CHARACTER`**: a difference confined to a non-scalar `Char` (surrogate or `> 0x10FFFF`, which Lisp clamps to `U+FFFD`), or a Lisp type error rejecting such a code point, is counted and listed once per function without failing; any difference elsewhere still fails.

### Failure records, debugging, and whole-image checks

- **Shrinking & repros**: on any `DIFF` or Lisp error, `conformance.ts` greedily shrinks the failing input and saves a self-contained record (`record.json` + `core/`) under `test/repros/<core>.<function>.<kind>/` (gitignored). Replay both lanes with:
  ```sh
  bun test/conformance.ts --repro <record dir>
  ```
- **Debug backtraces**: `conformance.ts --debug` emits with `--debug` and translates SBCL error backtraces back to Bend definitions via [`src/backtrace.ts`](../src/backtrace.ts).
- **Whole-image verification**: `bun test/conformance.ts --modules <dir>` verifies any core as emitted inside an `--image` output directory, loading its `NAMES.json` and dependency modules in order.

---

## 3. Generated Program Variants (`variants.sh`)

Beyond static fixtures, [`test/templates.ts`](../test/templates.ts) synthesizes well-typed Bend programs across 8 templates (`untaken`, `pairs`, `once`, `module`, `build`, `reuse`, `rebuild`, `frames`) to stress-test pass interactions and cross-module boundaries, shrinking template parameters first and inputs second on failure:

```sh
./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames] [--jobs J] [--cases C] [--keep]
```

---

## 4. Verification Results & Ecosystem Sweeps

All measurements below were taken on Apple M3 Max with Bend 2.0.40 and SBCL 2.6.10.

### Real production cores

- **Host cores (`host-app`, `bend-csv`, schema migration)**: 78 cores emitted standalone -> **37,663 cases equal**, **0 differences** (70 cores equal on every case; 7 cores equal on every case Bend finished; 1 core timed out in Bend). On the current whole-image emitter, `host-app` passes **74 / 74** host cores against Bend's native build (`0` differ).
- **Throughput snapshot** (ms, median of 3 runs; native is process wall time, JS and Lisp are inside `main`; identical digests):

| Workload | Size | Bend native | Bend JS | Emitted Lisp |
|---|---:|---:|---:|---:|
| ledger (steps) | 1,000,000 | 270 | 182 | 114 |
| ledger (steps) | 10,000,000 | 2,730 | 1,739 | 1,028 |
| `plan` (rows) | 1,000 | 560 | 872 | 2 |
| `plan` (rows) | 3,000 | 18,290 | 28,891 | 20 |
| CSV build (77-byte blocks) | 13,000 (1 MB) | 10 | 2 | 0 |
| `csv` (build + parse) | 13,000 (1 MB) | 20 | 84 | 25 |
| `csv` (build + parse) | 130,000 (10 MB) | 190 | 649 | 267 |

### BendHub pure-package sweeps (`tools/hub/hub-sweep.py`)

`tools/hub/hub-sweep.py <work-dir>` fetches every pure BendHub package (no native code directly or transitively), emits it, and compiles/loads the result in SBCL.

- **Compile sweep** (157 pure packages, 584 units, ~194,400 defuns):
  - **559** `SBCL_CLEAN` (compiled and loaded with zero warnings),
  - **1** `SBCL_STYLE_WARN` (`bend-ml-bpe-tokenizer`: an unreachable `Unit{}` against a declared pair),
  - **0** `SBCL_WARN`, **0** `SBCL_ERROR`, **0** `EMIT_CL_FAIL`,
  - **3** `EMIT_CL_REFUSED` by policy (`bend-ml-tensor-gpu` and `bendtorch-gpu` duplicate an array in `@unsafe`; `bend-visgraph` calls `Array.atomic.add`),
  - **21** `UPSTREAM_BEND_FAIL` (rejected by Bend 2.0.40 itself).
- **Differential value sweep (`--run`)** (549 units, 5 cases/function, 6 jobs, 21 minutes):
  - **309** units equal, **138** with no callable public function, **102** `spec/` proof-spec files skipped, **0** failures, **0** timeouts.
  - **23,041** public functions compared across **113,949** cases: **113,307 equal**, 236 not answered by Bend's native build (212 in `argon2`), 371 `NOT A CHARACTER` (non-scalar `Char`), 35 at a shared limit, **0 differences**.

---

## 5. Benchmarks & Scoreboard

Performance suites and static/dynamic scoreboards live under [`bench/`](../bench/README.md):

- [`bench/crypto/`](../bench/crypto/README.md) — hashes, ciphers, and MACs vs. Bend native and Ironclad
- [`bench/hash/`](../bench/hash/README.md) — `bend-kit-hash` vs. Bend native and Ironclad
- [`bench/regex/`](../bench/regex/README.md) — `bend-kit-regex` differential testing vs. Go `regexp` and throughput vs. Bend native and `cl-ppcre`
- [`bench/text/`](../bench/text/README.md) — JSON, CSV, and Markdown vs. Bend native
- [`bench/score/`](../bench/README.md) — static counts, pass reports, SBCL notes/FASL sizes, and regression diffs
