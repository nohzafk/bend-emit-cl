# bend-emit-cl

English | [简体中文](./README.zh-CN.md)

> **Proved core. Native speed. Live code.**  
> Bend 2 + Common Lisp, one runtime.

`bend-emit-cl` compiles pure [Bend 2](https://github.com/bendlang/bend) packages into **zero-dependency, statically typed Common Lisp** that SBCL turns directly into native machine code inside your running Lisp image.

Write the critical logic — parsers, state machines, wire codecs, crypto, regex engines, physics kernels — in Bend 2 (or import an existing package from BendHub), prove its invariants with Bend's proof kernel, and call it from Common Lisp with no FFI boundary, no C runtime, and no per-frame garbage.

<p align="center">
  <img src="./docs/images/split-architecture.png" alt="Bend 2 + Common Lisp in one SBCL runtime" width="640">
</p>

---

## Why `bend-emit-cl`?

Programming languages pull in two directions: **UP** toward abstraction (macros, DSLs, live REPL development) and **DOWN** toward the machine (unboxed numbers, zero heap garbage, native speed) — alongside **machine-checked proofs**.

<p align="center">
  <img src="./docs/images/language-tradeoffs.png" alt="Language trade-offs: UP vs DOWN and proofs" width="640">
</p>

No single syntax holds all three cleanly:

- **C and Zig** stay simple on the metal, with no proofs and no live image.
- **Rust** gives safety and speed, at the cost of lifetimes and complexity.
- **Haskell and Lean** give abstraction and proofs, far from the metal and behind an FFI wall.
- **Common Lisp (SBCL)** already reaches both **UP** (macros, conditions & restarts, live REPL) and **DOWN** (unboxed floats, modular machine integers, native compilation) — it only lacks a proof kernel.

`bend-emit-cl` splits the job **without splitting the runtime**:

1. **Proved core (Bend 2)** — Small, pure, total functions with kernel-checked proofs. Easy to read, easy to verify, impossible for untrusted host code to corrupt.
2. **Compiled DOWN (`bend-emit-cl` → SBCL)** — Bend's static types and linearity tell the compiler how to unbox structs, pairs, sums, `Maybe`, and string cursors directly into SBCL registers and multiple values (`cl:values`).
3. **Built UP (Common Lisp)** — Macros, DSLs, networking, UI, and live coding wrap *around* the proved core, never inside it.
4. **One runtime** — Compiled Bend *is* SBCL code: one heap, one stack, one debugger. No FFI glue, no separate binary, and live fault recovery when Lisp code fails.

In practice, this lets you drop proved BendHub libraries (linear-time RE2 regex, JSON, CSV, Markdown, hashing, crypto) straight into a Common Lisp application — or run dozens of proved decision cores natively inside a single SBCL process.

---

## See It in Action

Two interactive demos in [`demos/`](./demos/) show all four pieces working together in real time:

### 1. [Falling Sand](./demos/falling-sand/README.md) — Proved physics at 120 FPS, 0 B/frame

A 512 × 512 world (262,144 cells, 7 materials: sand, water, lava, steam, stone, wall) driven by a single Bend function (`step_block`) with 5 kernel-checked conservation and gravity laws. `bend-emit-cl` unboxes its 2×2 block return into four plain values (`$step_block$mv`), running in a native SDL3 window at **120 FPS with 0 bytes allocated per frame**.

<p align="center">
  <img src="./docs/images/demo-falling-sand.png" alt="Falling sand demo running at 121 FPS and 0 bytes/frame" width="720">
</p>

Press `U` while it runs to toggle between the unboxed multiple-value twin and a boxed struct return — the frame rate holds while allocation jumps from **0 B/frame** to **6.2 MB/frame**:

<p align="center">
  <img src="./docs/images/boxed-vs-values.png" alt="Boxed struct return (6.2 MB/frame) vs bend-emit-cl multiple values (0 B/frame)" width="640">
</p>

### 2. [Particle Galaxy](./demos/galaxy/README.md) — Live-coded Lisp DSLs around a proved core

50,000–200,000 glowing 3D particles stepped by a Bend-proved `step` core (proved box containment and speed bound for *any* force — even `NaN` or `∞`) at **0 bytes/frame**, streamed over WebSocket from the same SBCL process (whose SHA-1 and base64 handshake also come from BendHub packages compiled by `bend-emit-cl`). Evaluate a `(deffield vortex ...)` macro in Emacs over SLY and the galaxy responds immediately without ever breaking the proved boundary:

<p align="center">
  <img src="./docs/images/demo-galaxy-live.png" alt="Particle galaxy demo with live-coded vortex force field in Emacs SLY" width="720">
</p>

### 3. One Runtime — When live code fails, park instead of crash

Because the Lisp host and compiled Bend core share one SBCL stack, a bug in an unproved live-coded force field (like `(sqrt (- r 0.5))` returning a complex number) never crashes the process. The simulation **parks on its live stack** in `sly-db`, keeps all 50,000 particles intact, lets you fix the code in Emacs, and picks `RETRY-FRAME` to resume right where it stopped:

<p align="center">
  <img src="./docs/images/demo-galaxy-parked.png" alt="Galaxy parked on live stack in SLY debugger with RETRY-FRAME restart" width="720">
</p>

---

## Benchmarks

How fast is pure Bend compiled to SBCL compared to **Bend's own native C build (`bend -o`)** and hand-written Common Lisp libraries (**Ironclad**, **cl-ppcre**)?

All numbers below are single-core runs on an Apple M3 Max (Bend 2.0.40, SBCL 2.6.10, Ironclad 0.61), verifying identical output across every lane. Full tables and scripts live in [`bench/`](./bench/README.md).

### Text processing ([`bench/text`](./bench/text/README.md)) — fastest of 15 calls

| Package | Operation | Bend Native (C) | `bend-emit-cl` (SBCL) | Ratio (`cl / native`) |
|---|---|---:|---:|---:|
| Markdown | `to_html` (35 KB) | 13.59 ms | **4.06 ms** | **0.3× (3.3× faster)** |
| CSV | `encode` | 9.86 ms | **7.70 ms** | **0.8× (1.3× faster)** |
| CSV | `parse` | 4.96 ms | 5.69 ms | 1.1× |
| JSON | `unique.keys` | 2.27 ms | 2.32 ms | 1.0× |
| JSON | `encode.parts` | 4.09 ms | **3.68 ms** | **0.9× (1.1× faster)** |
| JSON | `encode.bytes` | 2.76 ms | 3.30 ms | 1.2× |
| JSON | `parse.bytes` | 3.25 ms | 6.66 ms | 2.1× |

### Hashing ([`bench/hash`](./bench/hash/README.md)) — 16.7 MB input, fastest of 15 calls

| Algorithm | Bend Native (C) | `bend-emit-cl` (SBCL) | `cl` Heap / call | Ironclad (CL) |
|---|---:|---:|---:|---:|
| `crc32` | 6.41 ms | **10.11 ms** | **0.0 MB** | 52.95 ms (5.2× slower) |
| `crc32_short` (16 B × 100k) | 0.41 ms | **1.10 ms** | 3.2 MB | 15.19 ms (13.8× slower) |
| `adler32` | 15.65 ms | 16.62 ms | **0.0 MB** | 13.04 ms |
| `fnv1a32` | 17.62 ms | 20.80 ms | **0.0 MB** | — |
| `fnv1a64` | 37.34 ms | 51.41 ms | **0.0 MB** | — |
| `xxh64` | 6.09 ms | 10.60 ms | **0.0 MB** | — |
| `siphash13` | 4.42 ms | 9.12 ms | **0.0 MB** | 3.06 ms |

### Cryptography ([`bench/crypto`](./bench/crypto/README.md)) — 1 MiB input, `bend-collections`, fastest of 7 calls

| Algorithm | Bend Native (C) | `bend-emit-cl` (SBCL) | Ratio (`cl / native`) | Ironclad (CL) |
|---|---:|---:|---:|---:|
| `poly1305` | 435.19 ms | **106.60 ms** | **0.2× (4.1× faster)** | 1.01 ms |
| `chacha20poly1305` | 480.71 ms | **173.28 ms** | **0.4× (2.8× faster)** | — |
| `sha3_256` | 18.01 ms | **9.22 ms** | **0.5× (2.0× faster)** | 3.13 ms |
| `chacha20` | 25.43 ms | **14.66 ms** | **0.6× (1.7× faster)** | 7.69 ms |
| `sha512` | 20.70 ms | **19.33 ms** | **0.9× (1.1× faster)** | 4.33 ms |
| `blake2s` (array, 0.0 MB) | 1.32 ms | 4.72 ms | 3.6× | 3.85 ms |
| `sha256` (0.0 MB) | 5.00 ms | 11.51 ms | 2.3× | 5.74 ms |

### Regex & real-time simulations

- **RE2 Regex ([`bench/regex`](./bench/regex/README.md))**: Across the full single-core regex benchmark suite (1M-char scans + short/medium case batches), emitted Lisp completes in **6.3 s** total CPU vs. **18.3 s** for Bend native and **21.5 s** for `cl-ppcre` — while staying linear-time on patterns where `cl-ppcre` backtracks, and matching Go's `regexp` across **43,000** differential test cases.
- **Interactive simulations ([`demos/`](./demos/))**: Falling sand steps 262,144 cells in **~1.8 ms** at **120 FPS / 0 B per frame**; Particle galaxy steps 50,000 particles in **~1 ms** (200,000 in **~3.6 ms**) at **0 B per frame**.

---

## Tested Across the BendHub Ecosystem (157 Pure Packages)

To ensure `bend-emit-cl` works on real third-party Bend packages — not just toy fixtures — [`tools/hub/hub-sweep.py`](./tools/hub/hub-sweep.py) fetches **every pure package on BendHub** (no native code directly or transitively) and verifies them in two stages:

### 1. Native SBCL compilation sweep (563 valid units across 157 pure packages, ~194,400 functions)

| Outcome | Units | Notes |
|---|---:|---|
| Compiled & loaded cleanly (**zero warnings**) | **559** | Native SBCL `.fasl` built and loaded without a single warning |
| Style warning only | **1** | `bend-ml-bpe-tokenizer` (unreachable `Unit{}` branch) |
| Compiler warnings / errors / emitter failures | **0** | Zero compiler warnings, zero errors, zero crashes |
| Refused by pure-core policy | 3 | `@unsafe` array duplication (2) or live `Array.atomic.add` (1) |

### 2. Differential value sweep against Bend's native build (`--run`)

Every compilable unit (549 units, 5 seeded random cases per callable public function, 6 parallel workers, 21 minutes) is executed through both **Bend's native build (`bend -o`)** and **emitted Common Lisp under SBCL** on identical inputs:

- **23,041** public functions compared across **113,949** generated cases
- **113,307** cases **identical** between Bend native and SBCL
- **0 differences**, **0 failures**, **0 timeouts**
- *(Remaining cases: 236 not answered by Bend's native build, 371 documented non-scalar `Char` clamping to `U+FFFD`, and 35 hitting a shared limit; 102 `spec/` proof-specification files and 138 units without callable public functions skipped.)*

On top of the ecosystem sweep, [`test/conformance.ts`](./test/conformance.ts) and [`variants.sh`](./variants.sh) fuzz-test fixtures and 11 randomized well-typed program templates, greedily shrinking any failure into a standalone `--repro` record. See [`docs/testing.md`](./docs/testing.md) and [`docs/conformance.md`](./docs/conformance.md) for details.

---

## Getting Started

### Requirements

- **To compile & run**: [Bun](https://bun.sh) (>= 1.4) and [SBCL](https://www.sbcl.org) (tested on SBCL 2.6.8–2.6.11).
- **Optional**: the `bend` CLI matching [`BEND_VERSION`](./BEND_VERSION) (`$BEND` or on `PATH`) is only needed to run Bend proofs (`bend check`), fetch packages from BendHub, or run the conformance test suite; [uv](https://docs.astral.sh/uv/) is only needed for `./test.sh`.

### Install

`bend-emit-cl` ships as a zero-dependency Bun CLI package (with the pinned Bend 2 frontend bundled in the package):

```sh
# Run directly without downloading the source repo
bunx bend-emit-cl hello.bend ./dist

# Or install the CLI globally
bun add -g bend-emit-cl
```

Or from a local git checkout (no `bun install` needed):

```sh
git clone https://github.com/nohzafk/bend-emit-cl.git
cd bend-emit-cl && tools/fetch-bend.sh   # Bend's source files, into vendor/bend
bun link   # puts `bend-emit-cl` on PATH (or run `./src/cli.js` directly)
```

### Quick Start: Bend to Native SBCL in 30 Seconds

Write a pure Bend file (`hello.bend`):

```bend
import Base

def sum_list.go(xs: List<&2, Nat>, acc: Nat) -> Nat:
  match xs:
    case []: acc
    case x <> rest: sum_list.go(rest, (acc + x : Nat))

def sum_list(xs: List<&2, Nat>) -> Nat:
  sum_list.go(xs, 0n)
```

Compile it to a standalone, zero-dependency Common Lisp file (`dist/hello.lisp` + `dist/hello.map.json`):

```sh
bend-emit-cl hello.bend ./dist
```

Compile to native machine code and call it from SBCL with an ordinary Lisp list:

```sh
sbcl --noinform --non-interactive \
  --eval '(compile-file "dist/hello.lisp")' \
  --load dist/hello.fasl \
  --eval "(print (bend.hello:sum-list '(1 2 3 4 5)))"
# => 15
```

There are **no Quicklisp or ASDF dependencies** — `dist/hello.lisp` is completely self-contained.

### Bridging a BendHub Package into Common Lisp

To use any pure BendHub library (such as `bend-kit-regex`, `bend-kit-json`, `bend-kit-csv`, `bend-kit-hash`, or `element-crypto`) from Common Lisp:

1. Write a small Bend entry file that imports the package and exposes the functions you need (see [`demos/galaxy/handshake.bend`](./demos/galaxy/handshake.bend) for a real example importing SHA-1 and base64 from BendHub; `bend` caches fetched packages under `~/.bend/lib` or `$BEND_LIB`).
2. Emit it with `bend-emit-cl my_bridge.bend ./dist --package my.bridge`.
3. Load it in SBCL: `(load (compile-file "dist/my_bridge.lisp"))` and call `(my.bridge:...)`.

Public Bend names normalize `_` and `.` to `-` in Lisp, and symbols that collide with `COMMON-LISP` get a `bend-` prefix (e.g., `bend-find`). For wrapping a Bend library as an idiomatic Common Lisp / ASDF library, see [`docs/cl-library.md`](./docs/cl-library.md).

### How Bend Types Look in Common Lisp

At public boundaries, `bend-emit-cl` automatically validates host inputs (`host_in`) and flattens returned strings (`host_out`):

| Bend Type | What you pass / get in Common Lisp | Under the hood in SBCL |
|---|---|---|
| `Nat` | Non-negative integer (`0 .. 2^48 - 1`) | Unboxed `(unsigned-byte 48)` fixnum (`bend-nat`) |
| `U32` | Integer (`0 .. 2^32 - 1`) | Unboxed `(unsigned-byte 32)` modular arithmetic |
| `F32` | `single-float` | Immediate 32-bit `single-float` (0 B heap, IEEE-754 via `ieee-floats`) |
| `Char` | Unicode code point (`fixnum`) | `bend-u32` (non-scalars clamp to `U+FFFD`) |
| `Bool` | `t` / `nil` | Native CL boolean |
| `String` | Ordinary `(simple-array character (*))` | Zero-copy slices (`bstr-slice`), binary ropes (`bstr-cat`), cursor loops |
| `List<T>` | Ordinary CL proper list (`cons` / `nil`) | Native `cons` lists + forward-linked cell loops |
| `Sigma<A, B>` | `tuple` struct (`tuple-fst`, `tuple-snd`) | Unboxed into `cl:values` across internal calls |
| `Maybe<T>` | `+none+` / `make-bend-some` / `bend-some-p` / `bend-some-value` | Niche representation: `Some{x}` allocates **0 bytes** for concrete `T` |
| `Array<U32>`, `Array<Char>` | `simple-vector` or `(simple-array (unsigned-byte 32) (*))` | `(or simple-vector (simple-array (unsigned-byte 32) (*)))`: a monomorphic `Array.new`/`ALeaf` allocates the unboxed `(simple-array (unsigned-byte 32) (*))`, while an array a polymorphic constructor made stays a `simple-vector` |
| `Array<F32>` | `simple-vector` or `(simple-array single-float (*))` | `(or simple-vector (simple-array single-float (*)))`: monomorphic allocations produce the unboxed `(simple-array single-float (*))` |
| `Array<A>` (polymorphic `A`) | `simple-vector` or either unboxed array | `(or simple-vector (simple-array (unsigned-byte 32) (*)) (simple-array single-float (*)))` |
| `Array<T>` (any other `T`) | CL `simple-vector` | Power-of-two mutable vector updated in place |
| Fieldless ADTs | Fixnum `0 .. K-1` + `+<ctor>+` / `<ctor>-p` | Immediate `(integer 0 K-1)` |
| Other ADTs | Frozen `defstruct` + `+<ctor>+` singletons + `deftype` union | `sb-ext:freeze-type` (`is Type` records reused in place) |
| `IO<...>` | Omitted (pure cores only) | — |

*(Note: strings nested inside returned structs or lists may still be internal slices/ropes; call `bstr->string` to flatten them.)*

An `Array<U32>`, `Array<Char>`, `Array<F32>` or polymorphic `Array<A>` is a union of Lisp array types, so read a returned array with `aref` and test it with `vectorp` or `typep` — not `svref` or `simple-vector-p`, which miss the unboxed arrays (`svref` signals a `TYPE-ERROR` on one). Passing a `simple-vector` in where `Array<U32>`, `Array<Char>` or `Array<F32>` is expected still works: the elements are read and written in place and the same object comes back (`eq`), with no copy. Passing a `simple-array` of the other specialized element type — say `single-float` where `Array<U32>` is expected — signals a `TYPE-ERROR`.

---

## Usage & CLI Reference

### Single file vs. multi-module image (`--image`)

- **Single file** (`bend-emit-cl core.bend ./dist`) bundles the runtime, reachable Base definitions, and transitive imports into one self-contained `.lisp` file and package.
- **Whole image** (`bend-emit-cl --image IMAGE.json ./dist`) emits **many Bend cores into one SBCL image** in a single pass — writing one `.lisp` file and package per module (in load order), one `base.lisp`, a shared `runtime.lisp`, and `NAMES.json`. All optimization passes optimize **across module boundaries** (cross-module `cl:values` unboxing, string cursors, helper sinking, inlining) with no serialized interface files:

```json
{
  "runtime": "bend.runtime",
  "base": { "package": "bend.base", "file": "base.lisp" },
  "modules": [
    { "id": "kit/hash", "package": "bend.kit.hash", "source": "bend-lib:bend-kit-hash@0.3.2.0/hash.bend" },
    { "id": "app/core", "package": "my.app.core", "source": "./core.bend" }
  ]
}
```

By default, `base.lisp` contains only the Base functions and types reached by your modules (matching single-file mode). Pass `--full-base` (or `"full": true` under `base`) if host Lisp or REPL code needs every runnable Base function even when unreferenced. Module `source` accepts absolute paths, paths relative to the manifest, or `bend-lib:<path>` under `$BEND_LIB`.

A module that host Lisp never calls (a table or helper library that only other modules import) can say `"importOnly": true`. It then gets no public entries, and its file holds only the defs that the other modules' entries reach, through any number of modules; its data types are still emitted. A manifest without the flag is emitted exactly as before. Use it for a large library of which an image calls a few functions.

A module that host Lisp calls a few functions of can instead name them: `"entries": ["compile", "find", "Span"]`, the names of defs and data types as the module's source writes them. Its public entries are the defs named, its file holds only the defs that those and the other modules' entries reach, and of its data types only those that emitted code, an emitted signature or a named type reaches; `"entries": []` is `importOnly` with the unreached data types left out too. A name that is no public def or data type of the module is refused.

### Inspecting optimizations (`--report`) & debugging (`--debug`, `backtrace`)

- **Check what the optimizer did**: `--report` (or `--report pairs,reuse,peel`) prints why each candidate pass applied or declined without changing the emitted `.lisp` or `.map.json`:
  ```sh
  bend-emit-cl demos/galaxy/galaxy.bend ./out --report pairs
  # pairs step [$step]: applied, twin $step$s0_1$mv takes p and f apart and returns the result as values
  ```
  Supported passes: `pairs`, `sums`, `reuse`, `rebuild`, `peel`, `build`, `fwd`, `frames`, `loop`, `sink`, `pick`.
- **Debug with Bend source locations**: `--debug` emits the exact same passes under `(speed 1) (safety 3) (debug 2)` so SBCL retains frames and checks every declared type at runtime. Translate any SBCL backtrace back to Bend function names and source lines offline using the generated `.map.json`:
  ```sh
  bend-emit-cl backtrace out/hello.map.json < backtrace.txt       # annotate every emitted symbol
  bend-emit-cl backtrace --frames out/ < backtrace.txt            # show error + emitted frames only
  ```
  ```text
  3: (BEND.HELLO::$SUM_LIST_GO [bend: sum_list.go hello:3] (140737488355328 140737488355328) 140737488355328)
  ```

### CLI Options & Environment Variables

```text
usage: bend-emit-cl <core.bend> <outdir> [options]
       bend-emit-cl --image <manifest> <outdir> [--full-base] [--report [<passes>]] [--arena] [--debug]
       bend-emit-cl backtrace [--frames] <map.json|dir>... < backtrace.txt

Options:
  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)
  --image <manifest>      Emit every module in the manifest into <outdir>/<id>.lisp in its own package,
                          with reachable Base, shared runtime.lisp, and NAMES.json
  --full-base             With --image, emit every runnable Base function and type even if unreferenced
  --report [<passes>]     Print applied/declined lines per candidate (comma-separated, or all passes)
  --arena                 Run eligible public functions inside an SBCL arena (opt-in; see docs/memory.md)
  --debug                 Emit with safety 3, debug 2, speed 1 (same passes and .map.json)
  -V, --version           Print tool and pinned Bend version
  -h, --help              Show this help text
```

- `BEND_LIB`: BendHub package cache directory (default `~/.bend/lib`).
- Diagnostic pass switches (`=0` to disable): `BEND_EMIT_SINK`, `BEND_EMIT_SUMS`, `BEND_EMIT_BOUNDED`, `BEND_EMIT_TABLES`.

### Programmatic API (embedding in a Bun build script)

Most users only need the `bend-emit-cl` CLI. If you are driving emission or generating FFI wrappers from a TypeScript/Bun build script, you can also import `bend-emit-cl` as a library:

```ts
import { emitCl, emitImage, describe } from "bend-emit-cl";

const { lispPath, exports, pub, report } = await emitCl("hello.bend", "dist", "my.hello", {
  debug: false,
  arena: false,
  report: undefined,
});

const image = await emitImage("IMAGE.json", "dist/image", { fullBase: false });
const info = await describe("hello.bend");
```

---

## Good to Know (Scope & Boundaries)

- **Pure cores only**: top-level `IO` functions are skipped at export; live calls to foreign FFI or unfilled `law` obligations fail at compile time.
- **Strict evaluation, matching Bend's native build**: expressions evaluate when control reaches them, sharing Bend's `2^48 - 1` immediate `Nat` cap (overflow signals rather than promoting to bignums). Untaken `match` arms, uncalled lambdas, short-circuited `Bool.and`/`Bool.or` operands, and the untaken side of `Bool.pick` are never evaluated.
- **Thread safety**: concatenated strings (`bstr-cat`) publish flattened caches via `compare-and-swap` and are safe to read concurrently across threads.
- **No duplicating non-`Data` values in `@unsafe` code**: any non-Base `@unsafe` def that uses a linear `is Type` record, `Array`, or function more than once on a path is refused at emit time.
- **SBCL target**: float traps/bits/NaN checks, `freeze-type`, `define-load-time-global`, `compare-and-swap`, and `--arena` require SBCL extensions. The generated runtime provides no fallback for other Lisp implementations. Large crypto/ML modules compile best with `--dynamic-space-size 4096`.

---

## Documentation & Deep Dives

Want to understand the compiler internals, optimization passes, measurements, or language design trade-offs?

| Document | Topic |
|---|---|
| [`docs/why-sbcl.md`](./docs/why-sbcl.md) | Why target SBCL instead of only C or Chez Scheme |
| [`docs/ir-and-pipeline.md`](./docs/ir-and-pipeline.md) | Two-phase typed IR, evaluation semantics, 15-stage pass pipeline, `--image`, and `defbend` layout |
| [`docs/optimizations.md`](./docs/optimizations.md) | Data representations, every optimization pass, SBCL hardening, and ideas evaluated & declined |
| [`docs/memory.md`](./docs/memory.md) | Allocation vs. GC findings, SBCL nursery tuning, `--arena` benchmarks & hazards, rejected strategies |
| [`docs/influences.md`](./docs/influences.md) | Ideas borrowed from Coalton, Jai, and Goose (plus the ARM64 NEON flat-tree SIMD experiment) |
| [`docs/testing.md`](./docs/testing.md) | The 8-layer testing architecture: style, typecheck, IR validation, SBCL runtime/GC/concurrency, conformance, fuzzing, and sweeps |
| [`docs/conformance.md`](./docs/conformance.md) | Differential testing against Bend's native build, failure shrinking, template variants, and BendHub sweeps |
| [`docs/cl-library.md`](./docs/cl-library.md) | Design note for shipping a Bend package as an idiomatic Common Lisp / ASDF library |
| [`demos/falling-sand/`](./demos/falling-sand/README.md) & [`demos/galaxy/`](./demos/galaxy/README.md) | Interactive SDL3 and Three.js demos with proved Bend cores and live SLY workflows |
| [`bench/README.md`](./bench/README.md) | Benchmarks (`crypto`, `hash`, `regex`, `text`) and scoreboards |

---

## Verification & Bend Source Pin

Run the local verification gate (style check, TypeScript typecheck, SBCL zero-warning compilation, runtime unit tests, Bend-native-vs-SBCL differential conformance, and randomized template variants):

```sh
./test.sh                        # full gate: style, typecheck, unit tests, conformance, variants
bun test/unit.ts                 # unit & SBCL runtime tests only (45 s budget)
bun test/conformance.ts --repro <record dir>   # replay a shrunken failure record
./variants.sh [--seed S] [--count N]           # randomized well-typed Bend program fuzzing
tools/hub/hub-sweep.py <work-dir>              # compile-sweep all pure BendHub packages
```

The emitter reads three files of Bend's source (`github.com/bendlang/bend`): `bend2/bend.ts`, `bend2/base.bend` and `LICENSE`. `BEND_SOURCE` pins them: the repository, the tag, the commit, and each file's sha256. `tools/fetch-bend.sh` downloads them into `vendor/bend/` (not in git), checks each sha256, and keeps no copy anywhere else; when the files are already right it does nothing. `./test.sh`, `./variants.sh` and `bun pm pack` (its `prepack`) run it. To move to another Bend release, `tools/fetch-bend.sh --update <tag>` resolves the tag's commit and rewrites `BEND_SOURCE` with the new sha256s and `BEND_VERSION`.

## License

MIT ([`LICENSE`](./LICENSE)). Bend's source under `vendor/bend/` carries its own license, [`vendor/bend/LICENSE`](./vendor/bend/LICENSE).
