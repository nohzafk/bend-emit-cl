# bend-emit-cl

English | [简体中文](./README.zh-CN.md)

> **Proved in Bend 2. Run natively in the SBCL image.**

`bend-emit-cl` is an optimizing compiler from pure [Bend 2](https://github.com/HigherOrderCO/Bend) cores to Common Lisp: Bend 2 checks the dependent types, proofs, and termination; `bend-emit-cl` erases proofs and optimizes the core on a two-phase typed IR into zero-dependency, statically typed Common Lisp; and SBCL serves as the native code generator and live runtime.

## Positioning & Architecture

Just as Bend Native compiles Bend 2 to C (with Clang/LLVM generating the native binary), `bend-emit-cl` builds a native compilation pipeline targeting Common Lisp and SBCL:

```text
.bend + PROOF.bend
  │
  ▼  [Frontend: vendor/bend (v2.0.40)]
Dependent type checking, proof verification, termination checks, Quant=0 erasure -> Checked HTerm Book
  │
  ▼  [Middle-end optimizer: bend-emit-cl (two-phase typed IR)]
Reachability pruning -> record rebuild & mutual-loop merge -> helper sinking
-> product & sum unboxing (cl:values) -> cross-call string cursors -> IR-weighted & per-round inlining
-> tail, forward-cell, buffer & heap-frame loops -> linear record reuse -> CPS tail preservation
-> dense U32 lookup tables -> typed defbend CL emission & package hygiene -> .lisp
  │
  ▼  [Native backend & live runtime: SBCL]
Type propagation, unboxing, register allocation, native x86-64/ARM64 machine code (.fasl)
+ generational GC + live image loading
```

### Why target SBCL

- **Proved cores inside a live image** — Compiling to C yields a closed binary; compiling to SBCL yields native modules living inside a Common Lisp image. Critical decisions (state machines, wire codecs, vetting rules, regex engines) stay proved in Bend 2, while scheduling, I/O, conditions and restarts, REPL inspection, fault parking, and live patching live in SBCL — as in [host-app](https://github.com/example/host-app), which runs 70+ proved Bend cores inside a single SBCL image.
- **Native compiler and GC with zero external runtime** — Rather than re-implementing reference counting, slab allocators, and closure dispatch tables in C, `bend-emit-cl` builds directly on SBCL's Python compiler, generational copying GC, native closures, and `cons` lists. Emitted `.lisp` files carry no external Lisp dependencies.
- **Tailored for pure functional, symbolic, and text-heavy workloads** — Zero-copy string cursors and ropes, product and sum-state unboxing into `cl:values`, niche `Maybe<T>` and fixnum enums, and linear `is Type` cell reuse let pure Bend parsers, state machines, and symbolic cores run at native speed inside SBCL while keeping fast compile-load iteration.

## Features

- **Type-directed compilation from checked `HTerm` AST** — invokes `Bend.book_load` and `Bend.book_valid` directly from the pinned `vendor/bend` submodule (v2.0.40): no standalone parser, no JS reverse-engineering, with dependent types, proofs, and `Quant = None` parameters stripped cleanly at the source and lowered into a validated two-phase typed IR (`src/ir/`).
- **Zero-dependency, statically typed Common Lisp output** — emits an isolated `(defpackage ...)` under `(speed 3) (safety 1) (debug 0)` with structured `defbend` forms, sealed `:read-only t` structs (`sb-ext:freeze-type`, or mutable cells for linear reuse), `define-load-time-global` singletons, niche `Maybe<T>` without a `Some` wrapper, fixnum `0..K-1` fieldless enums, unboxed arithmetic (`(unsigned-byte 48)` `Nat`, `(unsigned-byte 32)` `U32`, immediate IEEE-754 `single-float` `F32`), native `cons` lists, dense `U32` lookup tables, and boundary conversions (`host_in` / `host_out`).
- **By value, and nothing computed that control does not reach** — an expression is computed where control reaches it, as in Bend's compiled lanes, and every parameter is a plain value declared at its type; `Bool.pick`, `Bool.and`, and `Bool.or` compile to Lisp conditionals; the **sink pass** (`src/pass/sink.ts`) inlines small helper defs at their call sites with computed arguments placed at their single read, so Bend's `match`-on-`Bool` helpers compute only the taken side.
- **Product & sum unboxing and linear record reuse** — the value-phase **product pass** (`src/pass/products.ts`) splits `Sigma` pairs and single-constructor `is Data` records (including nested products and pass-through calls) into SBCL multiple values (`cl:values`); the **sum pass** (`src/pass/sums.ts`) splits sum-typed loop states into `(tag, slots...)`; **cell reuse** (`src/pass/reuse.ts`) updates linear `is Type` records in place; **record rebuild elimination** (`src/pass/rebuild.ts`) removes redundant take-apart-and-rebuild allocations.
- **Fast immutable strings** — `(simple-array character (*))` backed by O(1) slice cursors (`bstr-slice`), retention-bounded copy-out (`bstr-store`), binary rope concatenation (`bstr-cat`, `>= 64` chars) with lock-free bounded flattening, reverse and forward buffer loops (`src/pass/loops.ts`), and the value-phase **cursor pass** (`src/pass/cursor.ts`) carrying `(base, index, end)` across calls without allocating slices.
- **Stack-safe recursion** — Tarjan SCC tail-loop compilation (`tail-loop`, with single-def merging via `src/pass/merge.ts`) gives self- and mutually tail-recursive functions O(1) stack depth; `src/pass/loops.ts` turns eligible non-tail self-recursions into defunctionalized heap frames (`frame-loop`, holding only captured values) or forward-linked list cell loops (`collect-loop`, zero frames); `src/pass/bounded.ts` emits stack-recursive `$st` twins for known literal fuel `<= 256`; `src/pass/tails.ts` widens `ftype` results to `*` on CPS/tail-call cycles so SBCL preserves tail jumps.
- **Origin mapping, optimization reports, and debug builds** — every emitted def is one `defbend` form carrying a `(:from "<bend name>" "<module>:<line>")` header option and a `<stem>.map.json` entry; `--report` explains why each optimization pass applied or declined per candidate; `--debug` and `src/backtrace.ts` translate SBCL backtraces directly back to Bend definitions.
- **Clean Common Lisp package hygiene** — avoids ANSI `CL` package symbol collisions (`bend-*`, `(:shadow ...)`), disambiguates slot names like `p` (`*-p-slot`) and same-named sum types (`*-type`), enforces IR-weighted inlining budgets (`24` body / `96` expanded, plus per-round `:kept` inlining in `src/pass/inline.ts`), and supports SBCL arenas via `--arena`.

## Many cores in one image

By default an emitted file stands alone: it carries the runtime, reachable Base definitions, and every module it imports, in one package.

`--image <manifest> <outdir>` emits every module of an image in one run. It writes a file and package for each module, one for Base, a shared `runtime.lisp`, and `NAMES.json`. All optimization passes see every module's defs together: cross-module product/sum/cursor twins, helper sinking, and inlining all work across package boundaries with no serialized interface files.

The manifest is a JSON file:

```json
{
  "runtime": "bend.runtime",
  "base": { "package": "bend.base", "file": "base.lisp" },
  "modules": [
    { "id": "kit/hash", "package": "bend.kit.hash", "source": "../vendor/bend-kit/hash/hash.bend" },
    { "id": "turn/loop", "package": "bend.turn.loop", "source": "../packages/turn/loop/core.bend" }
  ]
}
```

- **`modules`** is in load order: each module comes after every module it imports, and every imported file is listed in the manifest. A `source` can be absolute, relative to the manifest's directory, or `bend-lib:<path>` relative to `BEND_LIB` (default: `~/.bend/lib`).
- **`id`** names the module's file (`<outdir>/<id>.lisp`) and its defs in reports and origin maps. Output filenames (including `runtime.lisp` and Base's file) must be distinct.
- **`runtime`** is the package of the shared runtime written to `runtime.lisp`.

By default, every public function of every module and every runnable non-IO def and data type of Base is emitted. Pass `--prune-base` (or set `"prune": true` under `base` in the manifest) to emit into Base only the defs and data types reached by the manifest's modules — useful when shipping a self-contained library in a private Base package. Template instances (`~N`) land in the first module in load order that reaches them; twins sit directly after their base def. Re-emit the image when any module changes.

Use `bun test/conformance.ts --modules <dir>` to verify any core as emitted inside `<dir>` using its `NAMES.json`.

## Requirements

- [Bun](https://bun.sh) (runs the TypeScript CLI and tests)
- [SBCL](https://www.sbcl.org) (tested with SBCL 2.6.8, 2.6.9, and 2.6.10)
- The `bend` CLI matching `BEND_VERSION` (`$BEND` or `bend` on `PATH`): the reference `test/conformance.ts` compares against. `./test.sh` fails without it; `SKIP_CONFORMANCE=1 ./test.sh` skips conformance and notes so on its last line.
- [uv](https://docs.astral.sh/uv/): the unit tests run `pytest` on `tools/hub/hub-sweep.py` via `uv run --with pytest`. `./test.sh` fails without it.

## Quick Start

```sh
# Compile a pure Bend core to Common Lisp
./src/cli.js path/to/core.bend ./dist

# Compile to native FASL and call from SBCL
sbcl --noinform --non-interactive \
  --eval '(compile-file "dist/core.lisp")' \
  --load dist/core.fasl \
  --eval '(print (bend.core:my-fn 42))'
```

## CLI Reference

```text
usage: bend-emit-cl <core.bend> <outdir> [options]
       bend-emit-cl --image <manifest> <outdir> [--prune-base] [--report [<passes>]] [--arena] [--debug]

Options:
  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)
  --image <manifest>      Emit every module the manifest names in one run, each into <outdir>/<id>.lisp in its own
                          package, with Base, the runtime (runtime.lisp) and the names of it all (NAMES.json)
  --prune-base            With --image, emit into Base only the data types and functions reached by the
                          manifest's modules (or set base.prune in the manifest)
  --report [<passes>]     After writing, print a line per candidate of each pass named (comma-separated;
                          default: all of pairs, reuse, build, fwd, rebuild, frames, pick, peel, loop, sink, sums):
                          whether the pass applied, or what stopped it
  --arena                 Run each public function in an arena (SBCL), where its types allow it
  --debug                 Compile for tracing a failure back to Bend: safety 3, debug 2, speed 1, every
                          pass as without it
  -V, --version           Print tool and pinned Bend version
  -h, --help              Show this help text
```

Environment variables:

- `BEND_LIB`: BendHub package cache directory (defaults to `~/.bend/lib`).
- Pass switches (set to `0` to disable for diagnostics): `BEND_EMIT_SINK`, `BEND_EMIT_SUMS`, `BEND_EMIT_BOUNDED`.

### Optimization pass reports (`--report`)

`--report` prints one line per candidate for each requested pass after `wrote …` without changing the emitted `.lisp` or `.map.json` (an unknown pass name exits with code 2):

```text
<pass> <Bend def> [<Lisp name>]: applied[, <detail>]
<pass> <Bend def> [<Lisp name>]: declined: <condition>
```

Supported passes:
- `pairs` — `Sigma` pairs and single-constructor `is Data` records split into multiple values (`cl:values`) and unboxed parameters.
- `reuse` — linear `is Type` record parameters updated in place (`Fill`) and `$r` maker twins.
- `build` — tail-loop string accumulators lowered to reverse growable buffers.
- `fwd` — right-recursive string builders lowered to forward `buffer-loop`s.
- `rebuild` — redundant take-apart-and-rebuild record constructions replaced by the original variable.
- `frames` — non-tail self-calls lowered to `frame-loop`, forward-linked `collect-loop` (for `List`), and bounded stack-recursive `$st` twins (`fuel <= 256`).
- `pick` — `Bool.pick` calls lowered directly to `if`.
- `loop` — multi-def mutual tail-call SCCs merged into a single def's loop.
- `sink` — small helper bodies inlined at call sites with computed arguments placed at their single read.
- `peel` — string loops and readers specialized to `(base, idx, end)` fixnum cursors and suffix index returns.
- `sums` — sum-typed loop states split into `(tag, slots...)` registers.

### Debug builds (`--debug`) and backtraces

`--debug` emits the exact same code under `(declaim (optimize (speed 1) (safety 3) (debug 2)))` (including `runtime.lisp` in `--image` mode), so failures happen in the same code with the same `<stem>.map.json` while SBCL retains call frames, arguments, and runtime type checks.

In `<stem>.map.json`, `file` is the module ID (not a host path), matching `(:from "<def>" "<module>:<line>")`. [`src/backtrace.ts`](./src/backtrace.ts) annotates SBCL backtraces offline without adding metadata to the Lisp image:

```sh
bun src/backtrace.ts out/core.map.json < backtrace.txt       # translate every emitted symbol
bun src/backtrace.ts --frames out/ < backtrace.txt           # error + frames of emitted code only
```

```text
3: (BEND.BASIC::$SUM_LIST_GO [bend: sum_list.go basic.bend:23] (140737488355328 140737488355328) 140737488355328)
```

## Library API

```ts
import { emitCl, emitImage, describe } from "bend-emit-cl";

const { lispPath, exports, pub, report } = await emitCl("src/core.bend", "dist", "my.core", {
  debug: false,
  arena: false,
  report: undefined,
});

const image = await emitImage("IMAGE.json", "dist/image", {
  pruneBase: false,
  debug: false,
  arena: false,
});

const info = await describe("src/core.bend");
```

- **`emitCl(corePath, outDir, pkgOverride?, opts?)`**: validates the Bend book, rejects `TODO` holes and live foreign/law calls, and writes `<stem>.lisp` and `<stem>.map.json` into `outDir`. Returns `{ lispPath, exports, pub, report }`.
- **`emitImage(manifestFile, outDir, opts?)`**: emits all modules in `manifestFile`, Base, `runtime.lisp`, and `NAMES.json` into `outDir`. Returns `{ dir, files, report }`.
- **`describe(corePath)`**: returns `{ fns, adts }` metadata (parameter/return `Ty` trees, live/erased arities, round-counting/size marks, and ADT constructors/accessors).

## Type & Runtime Mapping

| Bend Type | Internal Lisp Representation | Host / Public Boundary |
|---|---|---|
| `Nat` | `(unsigned-byte 48)` fixnum (`bend-nat`, capped at `2^48 - 1`) | Integer `0 .. 2^53` via `nat-in` |
| `U32` | `(unsigned-byte 32)` (`bend-u32`, mod `2^32`) | `(unsigned-byte 32)` |
| `F32` | immediate unboxed IEEE-754 `single-float` | `single-float` (under `ieee-floats`) |
| `Char` | `bend-u32` Unicode scalar code point | fixnum code point |
| `Bool` | `nil` (`False`) / `t` (`True`) | `boolean` |
| `String` | flat string / `bstr-slice` / `bstr-cat` rope | Flat `(simple-array character (*))` via `str-in` / `bstr->string` |
| `List<T>` | Native CL `cons` / `nil` | Proper list |
| `Sigma<A, B>` | Frozen `tuple` struct (unboxed to `cl:values` internally) | `tuple` struct |
| `Cmp` | Frozen singletons `+lt+`, `+eq+`, `+gt+` (`bend-cmp`) | `bend-cmp` |
| `Word` | Frozen `wnil` / `wcon` structs (`bend-word`) | `bend-word` |
| `Array<T>` | Power-of-two mutable `simple-vector` (masked index) | CL `simple-vector` |
| `Maybe<T>` (`Base`) | `+none+` singleton + niche unboxed `Some` (`$some-box` for nested/`any`) | `+none+` / `make-bend-some` / `bend-some-p` / `bend-some-value` |
| Fieldless ADTs | Fixnums `0 .. K-1` (`(integer 0 K-1)`) | Fixnum + `+<ctor>+` / `<ctor>-p` / `deftype` |
| Other ADTs | Frozen `defstruct` + load-time global singletons + `deftype` union (`is Type` eligible for reuse) | Struct / singleton |
| `IO<...>` | Skipped at public export boundary (pure core only) | — |

## Scope & Constraints

- **Pure Bend cores only**: top-level `IO` functions are omitted from exports, and live calls to FFI/foreign definitions or unfilled `law` obligations (`Array.atomic.add`, etc.) raise an explicit compiler error.
- **Threads**: concatenated strings (`bstr-cat`) are safe to read concurrently across host threads (flattened strings publish via `compare-and-swap`). Function values are called at most once, as in Bend.
- **Live-image runtime reloads**: `runtime.lisp` retains `make-bthunk`, `bforce`, `bpass`, and `beager` with a load-time global marker for legacy code already in a live image; newly generated code does not call them. Do not call a saved function value after loading an incompatible runtime.
- **No duplicating non-`Data` values in `@unsafe` code**: any non-Base `@unsafe` def that may use a non-`Data` value (`is Type` record, `Array`, function, non-`Data` `Type` parameter) more than once on one path is refused at emit time; Base's `Array.fork` is emitted as a stub that signals if called.
- **`Nat` immediate cap (`2^48 - 1`)**: arithmetic past `281,474,976,710,655` signals `"bend: a Nat past the largest immediate 2^48-1"` rather than promoting to bignums.
- **Evaluation boundary ("The value is Bend's; where a limit is met may not be")**: emitted Lisp evaluates expressions where control reaches them, matching Bend's compiled lanes (JS on an `IO` `main`, and native C `bend file.bend -o bin`) with the same `2^48 - 1` `Nat` cap. Untaken `match` arms, uncalled `lambda` bodies, short-circuited `Bool.and`/`Bool.or` operands, and the untaken branch of `Bool.pick` are not computed. The emitter may omit unread computations (such as sunk helper arguments, `--report sink`) and never computes what control does not reach. Non-scalar `Char` values (surrogates or `> 0x10FFFF`) clamp to `U+FFFD` in Lisp strings; see [`test/fixtures/boundary.bend`](./test/fixtures/boundary.bend) and [`test/boundary-native.test.ts`](./test/boundary-native.test.ts).
- **Large modules**: compiling very large crypto/ML packages in SBCL works best with `--dynamic-space-size 4096` (or higher) and `--control-stack-size 512MB` for deep non-tail recursions that cannot be frame-looped.
- **SBCL-specific primitives**: `F32` bit conversions/traps/NaN checks, `freeze-type`, `define-load-time-global`, `compare-and-swap`, and `--arena` use `sb-kernel` / `sb-int` / `sb-ext` / `sb-vm` under `#+sbcl` reader conditionals.

## Documentation

| Document | Topic |
|---|---|
| [`docs/why-sbcl.md`](./docs/why-sbcl.md) | Positioning, language philosophy, and why SBCL instead of Chez Scheme |
| [`docs/ir-and-pipeline.md`](./docs/ir-and-pipeline.md) | Two-phase typed IR, evaluation semantics, pass pipeline, whole-image emission (`--image`), and `defbend` layout |
| [`docs/optimizations.md`](./docs/optimizations.md) | Data representations, optimization passes, SBCL hardening, and evaluated/not-built ideas |
| [`docs/memory.md`](./docs/memory.md) | Memory model, SBCL nursery measurements, arenas (`--arena`), hazards, and rejected strategies |
| [`docs/influences.md`](./docs/influences.md) | Ideas borrowed from Coalton, Jai, and Goose (including the flat-tree SIMD experiment) |
| [`docs/conformance.md`](./docs/conformance.md) | Verification gate, differential testing against Bend's native build, failure shrinking, variants, and BendHub sweeps |
| [`docs/cl-library.md`](./docs/cl-library.md) | Design note for packaging a Bend library as an idiomatic Common Lisp / ASDF library |
| [`bench/README.md`](./bench/README.md) | Benchmarks (`crypto`, `hash`, `regex`, `text`) and scoreboards |

## Verification & Submodule Pin

Run the full verification gate (style check, TypeScript typecheck, SBCL zero-warning compilation, runtime unit tests, Bend-native-vs-SBCL differential conformance, and generated variants):

```sh
./test.sh                        # full gate (JOBS=N controls parallelism; default half cores, max 6)
bun test/unit.ts                 # unit & SBCL runtime tests only (45 s budget; UNIT_JOBS=1 for serial)
bun test/conformance.ts --repro <record dir>   # replay a shrunken failure record
./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames]
```

See [`docs/conformance.md`](./docs/conformance.md) for oracle rules, automatic counting/size bounds, outcome classification, and BendHub sweep results (559/560 units clean on compile sweep; 113,307 cases equal with 0 differences on value sweep).

Bend's source is pinned in the `vendor/bend` submodule (`github.com/nohzafk/bend`, one commit deep): run `git submodule update --init` after cloning. To upgrade Bend, check out the target commit in `vendor/bend`, update `BEND_VERSION`, and commit the new pin.

## License

MIT ([`LICENSE`](./LICENSE)). Bend's source under `vendor/bend/` carries its own license, [`vendor/bend/LICENSE`](./vendor/bend/LICENSE).
