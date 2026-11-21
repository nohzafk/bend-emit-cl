# bend-emit-cl

English | [简体中文](./README.zh-CN.md)

> **Proved in Bend 2. Run natively in the SBCL image.**

`bend-emit-cl` is an optimizing compiler from pure [Bend 2](https://github.com/HigherOrderCO/Bend) cores to Common Lisp: Bend 2 checks the dependent types, proofs, and termination; `bend-emit-cl` erases proofs and optimizes the core into zero-dependency, statically typed Common Lisp; and SBCL serves as the native code generator and runtime.

## Positioning & Architecture

Just as Bend Native compiles Bend 2 to C (with Clang/LLVM generating the native binary), `bend-emit-cl` builds a native compilation pipeline targeting Common Lisp and SBCL:

```text
.bend + PROOF.bend
  │
  ▼  [Frontend: vendor/bend (v2.0.40)]
Dependent type checking, proof verification, termination checks, Quant=0 erasure -> Checked HTerm Book
  │
  ▼  [Middle-end optimizer: bend-emit-cl]
Reachability pruning -> strictness & thunk elimination -> tail loops & heap frames
-> product unboxing into values -> in-place record reuse -> string cursors & buffers
-> dense lookup tables -> typed CL emission & package hygiene -> .lisp + .iface.json
  │
  ▼  [Native backend & live runtime: SBCL]
Type propagation, unboxing, register allocation, native x86-64/ARM64 machine code (.fasl)
+ generational GC + live image loading
```

### Why target SBCL

- **Proved cores inside a live image** — Compiling to C yields a closed binary; compiling to SBCL yields native modules living inside a Common Lisp image. Critical decisions (state machines, wire codecs, vetting rules, regex engines) stay proved in Bend 2, while scheduling, I/O, conditions and restarts, REPL inspection, fault parking, and live patching live in SBCL — as in [host-app](https://github.com/example/host-app), which runs 70+ proved Bend cores inside a single SBCL image.
- **Native compiler and GC with zero external runtime** — Rather than re-implementing reference counting, slab allocators, and closure dispatch tables in C, `bend-emit-cl` builds directly on SBCL's Python compiler, generational copying GC, native closures, and `cons` lists. Emitted `.lisp` files carry no external Lisp dependencies.
- **Tailored for pure functional, symbolic, and text-heavy workloads** — Strictness inference, zero-copy string cursors and ropes, product unboxing into `cl:values`, and linear `is Type` cell reuse let pure Bend parsers, state machines, and symbolic cores run at native speed inside SBCL while keeping fast compile-load iteration.

## Features

- **Type-directed compilation from checked `HTerm` AST** — invokes `Bend.book_load` and `Bend.book_valid` directly from the pinned `vendor/bend` submodule (v2.0.40): no standalone parser, no JS reverse-engineering, with dependent types, proofs, and `Quant = None` parameters stripped cleanly at the source.
- **Zero-dependency, statically typed Common Lisp output** — emits an isolated `(defpackage ...)` under `(speed 3) (safety 1) (debug 0)`, immutable `:read-only t` structs (or mutable cells for linear reuse), unboxed arithmetic (`(unsigned-byte 48)` `Nat`, `(unsigned-byte 32)` `U32`, IEEE-754 `single-float` `F32`), native `cons` lists, dense `U32` lookup tables, and boundary conversions (`host_in` / `host_out`).
- **By-need parameters without pervasive thunking** — fixed-point strictness analysis (`sx_strict`) delays only conditionally used parameters via once-memoized `bthunk`/`bforce`, while computing cheap total arguments eagerly (`beager`), lowering `Bool.pick` to `if`, computing a self-tail accumulator's next value in its round, and typing thunk-free parameters (`THUNKFREE`).
- **Product unboxing & linear record reuse** — the value-phase product pass splits `Sigma` pairs and single-constructor `is Data` records (including nested products and pass-through calls) into SBCL multiple values (`cl:values`) to avoid heap allocation; `reuseCl` updates linear `is Type` records in place; the rebuild pass (`src/pass/rebuild.ts`, on the IR) removes redundant take-apart-and-rebuild allocations.
- **Fast immutable strings** — `(simple-array character (*))` backed by O(1) slice cursors (`bstr-slice`), retention-bounded copy-out (`bstr-store`), binary rope concatenation (`bstr-cat`, `>= 64` chars) with stackless/bounded flattening, string-builder loops (`buildCl`), forward-writing loops (`fwdCl`), and the value-phase cursor pass carrying `(base, index, end)` across calls without allocating slices.
- **Stack-safe recursion** — Tarjan SCC tail-loop compilation (`cl:prog` / `cl:psetq` / `cl:go`) gives self- and mutually tail-recursive functions O(1) stack depth; `unwindCl` transforms eligible non-tail self-recursions into defunctionalized heap frames (holding only captured values, not closures).
- **Origin mapping, optimization reports, and debug builds** — every emitted `defun` carries a `;; bend: <def> <file>:<line>` header and `<stem>.map.json` entry; `--report` explains why each optimization pass applied or declined per candidate; `--debug` and `src/backtrace.ts` translate SBCL backtraces directly back to Bend definitions.
- **Clean Common Lisp package hygiene** — avoids ANSI `CL` package symbol collisions (`bend-*`), disambiguates slot names like `p` (`*-p-slot`) and same-named sum types (`*-type`), emits `(declare (ignorable ...))`, enforces fixed inlining budgets (400 emitted body chars, 1200 after expansion), and supports SBCL arenas via `--arena`.

## Many cores in one image

By default an emitted file stands alone: it carries the runtime, Base's data types, and every module it imports, in one package. For many cores loaded together in a single SBCL image, three options share what they have in common:

- `--runtime-package <pkg>`: the core uses the runtime of that package and carries no copy; `--runtime <outdir>` writes it once as `runtime.lisp`. The runtime's package is locked after loading.
- `--base-package <pkg>`: Base's data types and functions are that package's; `--base <outdir>` writes it once as `base.lisp`. It needs `--iface`: a core reads the names of Base's constructors from Base's interface.
- `--iface <dir>`: an imported module is not emitted again but referred to in its own package. Each emitted package leaves its interface in `<dir>` (the symbol and lazy parameters of every function, the symbol of every constructor and type), and an importer reads it, so a module is emitted after the modules it imports.

`test/conformance.ts --modules <dir>` tests a core as it is in such a directory, or as it is in the image of `--image` when the directory has a `NAMES.json`.

### The whole image in one run

`--image <manifest> <outdir>` emits every module of an image at once. The files and packages are those of the three options above, a file for each module and one for Base, but the passes see every module's defs: an argument for another module's parameter is delayed only where that def may not read it, a pair or a record another module's def returns comes back in values, and a small def of another module is inline. No interface is read or written.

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

- **`modules`** is in load order: a module comes after every module it imports, and every imported file is a module of the manifest. A `source` is relative to the manifest's directory.
- **`id`** names the module's file, `<outdir>/<id>.lisp`, and its defs in the report. No two files of the image are one, `runtime.lisp` and Base's among them.
- **`runtime`** is the package of the runtime, written apart with `--runtime`.

Every public function of every module is emitted with its public entry, and every def of Base, called or not: nothing is left out because nothing in the image calls it. A def is written in its module's file; an instance of a template (`List.contains` for one type and one function) is written in the file of the first module, in load order, whose defs reach it; a twin a pass makes is written after its def.

The modules of one image must all be emitted again when one of them changes.

## Requirements

- [Bun](https://bun.sh) (runs the TypeScript CLI and tests)
- [SBCL](https://www.sbcl.org) (tested with SBCL 2.6.8, 2.6.9, and 2.6.10)
- The `bend` CLI of the version in `BEND_VERSION` (`$BEND`, `$BEND_TOOLCHAINS/bend-<version>/bin/bend`, or `bend` on `PATH`): the reference `test/conformance.ts` compares against. `./test.sh` fails without it; `SKIP_CONFORMANCE=1 ./test.sh` skips the comparison and says so on its last line.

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
       bend-emit-cl --image <manifest> <outdir> [--report [<passes>]] [--arena] [--debug]

Options:
  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)
  --base-package <pkg>    Base's data types and functions are this Lisp package's (with --iface)
  --runtime-package <pkg> Use the runtime of this Lisp package; the core carries no copy
  --runtime <outdir>      Write that package as <outdir>/runtime.lisp and stop (with --runtime-package)
  --iface <dir>           One package per Bend module: read the imports' interfaces from <dir>, write this core's there
  --base <outdir>         Write Base's data types and functions as <outdir>/base.lisp and stop (with --base-package, --iface)
  --image <manifest>      Emit every module the manifest names in one run, each into <outdir>/<id>.lisp in its own
                          package, with Base, the runtime (runtime.lisp) and the names of it all (NAMES.json)
  --exports <file>        With --iface: the export table, JSON { <source>: [<def>, ...] }; a def of this module that
                          is not listed is closed to other modules, and its parameters are freed of thunks
  --report [<passes>]     After writing, print a line per candidate of each pass named (comma-separated;
                          default: all of eager, pairs, reuse, build, fwd, rebuild, frames, pick, peel):
                          whether the pass applied, or what stopped it
  --arena                 Run each public function in an arena (SBCL), where its types allow it
  --debug                 Compile for tracing a failure back to Bend: safety 3, debug 2, speed 1, every
                          pass as without it; with --runtime, a runtime for such cores
  -V, --version           Print tool and pinned Bend version
  -h, --help              Show this help text
```

With `--iface`, a module cannot know which of its defs other modules call, so every parameter the strictness pass makes lazy stays one that may hold a thunk. `--exports <file>` tells it: the file is JSON, `{ <interface source>: [<def>, ...] }`, the defs of each module that another module refers to (a module's source is the absolute path of its file, Base's is `Base`). Each interface lists what its module refers to under `uses`, so the table is made by emitting every module once without `--exports` and joining those lists; every module is then emitted again with it. A def that is not listed is marked `closed` in the interface, and an emit that refers to a closed def is refused: the table is older than the sources, and has to be made again.

With `--iface`, each interface records the schema version, a content hash of the emitter and vendored checker (including `BEND_VERSION`), the runtime and Base package names, the arena mode for regular modules, and SHA-256 hashes of the module source and the interfaces it used. An emit refuses a used interface if its fingerprint is absent, its schema, emitter or options differ, or its source or any recorded import interface no longer matches. The error names the module to emit again. Unused stale interfaces are ignored. This is a validation check, not a build cache.

Environment variables:

- `BEND_LIB`: BendHub package cache directory (defaults to `~/.bend/lib`).

### What the optimization passes did (`--report`)

`--report` prints, after the `wrote …` line, one line for each candidate of each pass it names: a def that had the shape the pass looks for, and whether the pass applied there or which check stopped it. `--report` alone reports every pass it knows; `--report eager,pairs` (or `--report=eager,pairs`) only those; an unknown name is a usage error (exit 2). A line is:

```text
<pass> <Bend def> [<Lisp name>]: applied[, <detail>]
<pass> <Bend def> [<Lisp name>]: declined: <condition>
```

where `<Bend def>` is the def as its file names it (as in the `;; bend:` origin lines) and `<Lisp name>` the defun's name in the `.lisp`. The lines come in a fixed order, and the emitted `.lisp` and `.map.json` are identical with and without `--report`.

- `eager` (eager arguments): each parameter the strictness pass makes lazy. Applied: no call passes it a thunk, so it is read as a value. Declined: the first call that passes one (and why its argument is not cheap), or `--iface` when another module may call the def (every def without `--exports`, a listed def with it).
- `pairs` (pairs and `is Data` records taken apart): each pair or single-constructor `is Data` record parameter and result. Applied: a twin made, and what it takes apart or returns as values. Declined: parameter used whole, non-constructed loop update, no matching caller/consumer, or cap of 8 twins per def.
- `reuse` (record reuse): each parameter of an `is Type` record type of a def that reads fields and returns a record of that type. Applied: cell filled in and maker twin used. Declined: fields not read at head, no returning end makes one, another parameter already filled in, `@unsafe` def present, or `--arena`.
- `build` (string builder loops): loop parameters updated by prepending characters in tail position. Applied: characters written into a buffer.
- `fwd` (forward strings): defs prepending characters or strings in front of a self-call. Applied: pieces written forward into a buffer in a loop.
- `rebuild` (record rebuilt from its own fields): makes of a record from fields read off the same record in order. Applied: original record returned directly. Declined: fields out of order, or read from more than one record; a record that is not Data made more than once on a path, or in a function value.
- `frames` (heap frames): defs with non-tail self-calls. Applied: counts of self-calls moved to heap frames (and closures if any), calls left on stack, and whether a pair result passes through in two values.
- `pick` (`Bool.pick` as an `if`): calls of `Bool.pick` lowered directly to `if`.
- `peel` (strings read in place): string loops converted to fixnum index loops (`its string read in place`) or carrying cursors `(base, idx, end)` across callees, noting any remaining escape sites that materialize a slice.

A pass that reads a def's Lisp back (`pairs`, `reuse`, `build`, `fwd`, `peel`) declines a def whose Lisp has a `|` or `\` inside a symbol.

### Debug builds (`--debug`) and backtraces

`--debug` emits the same Lisp under `(declaim (optimize (speed 1) (safety 3) (debug 2)))` (including huge-body local declares). Every pass runs identically, so failures happen in the same code with the same `.map.json`, while SBCL retains call frames, shows arguments, and checks every declared type at run time.

With `--runtime-package`, emit the runtime with `--runtime <outdir> --runtime-package <pkg> --debug` so the debug policy matches across load and compile time.

`src/backtrace.ts` annotates SBCL backtraces and error messages with Bend origins using only the `.map.json` files (nothing added to the image):

```sh
bun src/backtrace.ts out/core.map.json < backtrace.txt       # translate every emitted symbol
bun src/backtrace.ts --frames out/ < backtrace.txt           # error + frames of emitted code only
```

```text
3: (BEND.BASIC::$SUM_LIST_GO [bend: sum_list.go basic.bend:23] (140737488355328 140737488355328) 140737488355328)
```

> Imported `.bend` modules are bundled into the emitted `.lisp` package unless `--iface` is given; see [Many cores in one image](#many-cores-in-one-image).

## Library API

```ts
import { emitCl, describe } from "bend-emit-cl";

const { lispPath, exports, pub } = await emitCl("src/core.bend", "dist", "my.core", {
  debug: false,
  arena: false,
  report: undefined,
});
const info = await describe("src/core.bend");
```

- **`emitCl(corePath, outDir, pkgOverride?, opts?)`**: `opts.debug` is `--debug`, `opts.arena` is `--arena`, `opts.report` is `--report`'s pass list. Validates the Bend book, checks for `TODO` holes and unsupported foreign/law calls, and writes `<stem>.lisp` and `<stem>.map.json` inside `outDir`. Returns `{ lispPath, exports, pub }`.
- **`describe(corePath)`**: returns `{ fns, adts }` metadata describing each public pure function's live/erased parameter counts, parameter/return `Ty` descriptor tree, and ADT constructors/accessors.

## Type & Runtime Mapping

| Bend Type | Internal Lisp Representation | Host / Public Boundary |
|---|---|---|
| `Nat` | `(unsigned-byte 48)` fixnum (`bend-nat`, capped at `2^48 - 1`) | Integer `0 .. 2^53` via `nat-in` |
| `U32` | `(unsigned-byte 32)` (`bend-u32`, mod `2^32`) | `(unsigned-byte 32)` |
| `F32` | unboxed IEEE-754 `single-float` | `single-float` (under `ieee-floats`) |
| `Char` | `bend-u32` Unicode scalar code point | fixnum code point |
| `Bool` | `nil` (`False`) / `t` (`True`) | `boolean` |
| `String` | `bend-str` / `bstr-slice` / `bstr-cat` rope | Flat `(simple-array character (*))` via `str-in` / `bstr->string` |
| `List<T>` | Native CL `cons` / `nil` | Proper list |
| `Sigma<A, B>` | `tuple` struct (unboxed to `cl:values` internally by the product pass) | `tuple` struct |
| `Cmp` | Singleton structs `+lt+`, `+eq+`, `+gt+` (`bend-cmp`) | `bend-cmp` |
| `Array<T>` | Power-of-two mutable vector with masked index (`& (len-1)`) | CL `simple-vector` |
| User ADTs | `defstruct` + `+ctor+` singletons + `deftype` union (`is Type` eligible for `reuseCl`) | Struct / singleton |
| `IO<...>` | Skipped at public export boundary (pure core only) | — |

## Scope & Constraints

- **Pure Bend cores only**: top-level `IO` functions are omitted from exports, and live calls to FFI/foreign definitions or unfilled `law` obligations (`Array.atomic.add`, etc.) raise an explicit compiler error.
- **No duplicating non-`Data` values in `@unsafe` code**: an `@unsafe` def that may use a non-`Data` value (`is Type` record, `Array`, function, `Type` parameter) more than once on one path is refused because `Array` and `is Type` records may be updated in place. Base's `Array.fork` is emitted to signal when called.
- **`Nat` immediate cap (`2^48 - 1`)**: arithmetic past `281,474,976,710,655` signals `"bend: a Nat past the largest immediate 2^48-1"` rather than promoting to bignums.
- **The value is Bend's; where a limit is met may not be**: live Bend code is pure and has to end, so the order things are computed in changes no value, and when the Lisp returns it returns the value Bend defines (an `@unsafe` def is outside this). The order does decide whether a limit is met on the way (the `Nat` cap, the control stack, the heap). A parameter a def does not read on every path is computed by need. Computed where they are written, read or not: the initializer of a binding; a field of a constructor; an argument of a function value; an operand of a built-in operation (but for the second of and/or and the two sides of `Bool.pick`); in a self-tail loop, an accumulator's next value. So the Lisp may signal or run out of stack where `bend file.bend`, which computes by need and has no `Nat` cap, gives an answer. Bend's native compiler (`bend file.bend -o x`) computes all of these and every parameter too, under the same `Nat` cap. [`test/fixtures/boundary.bend`](./test/fixtures/boundary.bend) has a def for each.
- **Large modules**: SBCL compilation of very large crypto/ML packages works best with `--dynamic-space-size 4096` (or higher) and `--control-stack-size 512MB` when deep non-tail Bend recursions run.
- **SBCL-specific float primitives**: `F32.bits`, `F32.from_bits`, `F32.show`, `F32.read`, and `ieee-floats` use `sb-kernel` / `sb-int:with-float-traps-masked` / `sb-ext` under `#+sbcl` reader conditionals.

## Documentation & Tests

- Architecture refactoring & three-phase compiler roadmap (Chinese): [`docs/refactor-plan.md`](./docs/refactor-plan.md).
- Detailed architecture, lowering passes, optimizations, and BendHub sweep data: [`docs/techniques.md`](./docs/techniques.md).
- Compiler improvement suggestions (S1–S5), code references, and validation goals: [`docs/compiler-improvements.md`](./docs/compiler-improvements.md).
- Typed IR & records unboxing RFC: [`docs/ir-records-rfc.md`](./docs/ir-records-rfc.md).
- Memory model findings (arenas, `dynamic-extent`, Goose ideas): [`docs/memory-ideas.md`](./docs/memory-ideas.md).
- Open regex performance notes: [`docs/regex-open.md`](./docs/regex-open.md).
- SIMD fold experiment conclusions: [`docs/simd-fold-experiment.md`](./docs/simd-fold-experiment.md).
- Shipping a Bend library as a Common Lisp library: [`docs/cl-library.md`](./docs/cl-library.md).
- Benchmarks (JSON, markdown, CSV): [`bench/README.md`](./bench/README.md).
- Bend's source is the submodule `vendor/bend` (`github.com/nohzafk/bend`, one commit deep): `git submodule update --init` after a clone. To move to another Bend version, check out its commit in `vendor/bend`, update `BEND_VERSION`, and commit the new pin.

Run the full verification gate (TypeScript check, SBCL zero-warning compilation, SBCL runtime semantics tests, Bend-vs-SBCL byte-for-byte conformance tests, and fixed generated variants):

```sh
./test.sh
# Control parallelism (default: half the cores, max 6):
JOBS=6 ./test.sh
# Unit & SBCL runtime tests only:
bun test ./test
```

`conformance.ts --debug` emits with `--debug` and translates SBCL error backtraces back to Bend via `src/backtrace.ts`. Fixtures can bound generated `Nat` values with `# conformance: nat-max <N> [<def> ...]` and exclude functions with `# conformance: skip <def> ... -- <why>`. Functions involving `F32` compare against Bend's native build (`bend -o`).

### Failure records

Any failing conformance comparison greedily shrinks the failing input and writes a self-contained record (`record.json` and `core/`) under `test/repros/<core>.<function>.<kind>/` (gitignored). Rerun a recorded failure on both lanes with:

```sh
bun test/conformance.ts --repro <record dir>
```

### Generated variants

In addition to fixed fixtures, `test/templates.ts` generates well-typed Bend programs across 8 templates (`untaken`, `pairs`, `once`, `module`, `build`, `reuse`, `rebuild`, `frames`) to stress-test pass interactions and cross-module (`--iface` / `--modules`) boundaries, shrinking failing template settings first and inputs second:

```sh
./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames] [--jobs J] [--cases C] [--keep]
```

## License

MIT (`LICENSE`). Bend's source under `vendor/bend/` carries its own license, `vendor/bend/LICENSE`.
