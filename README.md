# bend-emit-cl

English | [简体中文](./README.zh-CN.md)

> **Proved core. Native speed. Live code.**\
> Bend 2 + Common Lisp, one runtime.

`bend-emit-cl` is an optimizing compiler from pure [Bend 2](https://github.com/HigherOrderCO/Bend) cores to Common Lisp: Bend 2 checks the dependent types, proofs, and termination; `bend-emit-cl` erases proofs and optimizes the core into zero-dependency, statically typed Common Lisp; and SBCL compiles and runs it natively inside the live image.

## Demos

Two interactive demos show all three at once — a Bend-proved core, a zero-allocation SBCL hot loop, live Lisp macro DSLs over SLY, and parking on the live stack when Lisp code fails:

- **[Falling sand](./demos/falling-sand/README.md)** — a 512 × 512 world stepping a Bend-proved 2×2 Margolus kernel (`step_block`, mass conservation proved for every 2×2 cell combination) in a native SDL3 window at 120 FPS with 0 bytes allocated per frame; live-coded brushes and shaders freeze mid-fall on error and resume intact after a fix.
- **[Particle galaxy](./demos/galaxy/README.md)** — 50,000–200,000 glowing 3D particles stepped with unboxed single floats at 0 bytes/frame by a Bend-proved `step` core (proved box containment and speed bound for any force, NaN and infinities included), served over WebSocket from the same SBCL process; live-coded force fields park on the live stack on error and resume without losing the galaxy.

## Positioning & Architecture

Just as Bend Native compiles Bend 2 to C (with Clang/LLVM generating the native binary), `bend-emit-cl` builds a native compilation pipeline targeting Common Lisp and SBCL:

```text
.bend + PROOF.bend
  │
  ▼  [Frontend: vendor/bend (v2.0.40)]
Dependent type checking, proof verification, termination checks, Quant=0 erasure -> Checked HTerm Book
  │
  ▼  [Middle-end optimizer: bend-emit-cl]
Reachability pruning -> small helpers at their calls -> tail loops, forward list cells & heap frames
-> product unboxing into values -> in-place record reuse -> string cursors & buffers
-> dense lookup tables -> typed CL emission & package hygiene -> .lisp
  │
  ▼  [Native backend & live runtime: SBCL]
Type propagation, unboxing, register allocation, native x86-64/ARM64 machine code (.fasl)
+ generational GC + live image loading
```

### Why target SBCL

- **Proved cores inside a live image** — Compiling to C yields a closed binary; compiling to SBCL yields native modules living inside a Common Lisp image. Critical decisions (state machines, wire codecs, vetting rules, regex engines) stay proved in Bend 2, while scheduling, I/O, conditions and restarts, REPL inspection, fault parking, and live patching live in SBCL — as in [host-app](https://github.com/example/host-app), which runs 70+ proved Bend cores inside a single SBCL image.
- **Native compiler and GC with zero external runtime** — Rather than re-implementing reference counting, slab allocators, and closure dispatch tables in C, `bend-emit-cl` builds directly on SBCL's Python compiler, generational copying GC, native closures, and `cons` lists. Emitted `.lisp` files carry no external Lisp dependencies.
- **Tailored for pure functional, symbolic, and text-heavy workloads** — Zero-copy string cursors and ropes, product unboxing into `cl:values`, and linear `is Type` cell reuse let pure Bend parsers, state machines, and symbolic cores run at native speed inside SBCL while keeping fast compile-load iteration.

## Features

- **Type-directed compilation from checked `HTerm` AST** — invokes `Bend.book_load` and `Bend.book_valid` directly from the pinned `vendor/bend` submodule (v2.0.40): no standalone parser, no JS reverse-engineering, with dependent types, proofs, and `Quant = None` parameters stripped cleanly at the source.
- **Zero-dependency, statically typed Common Lisp output** — emits an isolated `(defpackage ...)` under `(speed 3) (safety 1) (debug 0)`, sealed `:read-only t` structs (`sb-ext:freeze-type`, or mutable cells for linear reuse), niche `Maybe<T>` without a `Some` wrapper, fixnum `0..K-1` fieldless enums, unboxed arithmetic (`(unsigned-byte 48)` `Nat`, `(unsigned-byte 32)` `U32`, IEEE-754 `single-float` `F32`), native `cons` lists, dense `U32` lookup tables, and boundary conversions (`host_in` / `host_out`).
- **By value, and nothing computed that control does not reach** — an expression is computed where control reaches it, as in Bend's compiled programs, and every parameter is a value declared at its type; `Bool.pick`, `Bool.and` and `Bool.or` are conditionals; a small helper def's body is put at its call with an argument at the one place the body reads it (`src/pass/sink.ts`), so the `match`-on-a-`Bool` helpers Bend code chooses with compute the side taken only.
- **Product unboxing & linear record reuse** — the value-phase product pass splits `Sigma` pairs and single-constructor `is Data` records (including nested products and pass-through calls) into SBCL multiple values (`cl:values`) to avoid heap allocation; `reuseCl` updates linear `is Type` records in place; the rebuild pass (`src/pass/rebuild.ts`, on the IR) removes redundant take-apart-and-rebuild allocations.
- **Fast immutable strings** — `(simple-array character (*))` backed by O(1) slice cursors (`bstr-slice`), retention-bounded copy-out (`bstr-store`), binary rope concatenation (`bstr-cat`, `>= 64` chars) with stackless/bounded flattening, string-builder loops (`buildCl`), forward-writing loops (`fwdCl`), and the value-phase cursor pass carrying `(base, index, end)` across calls without allocating slices.
- **Stack-safe recursion** — Tarjan SCC tail-loop compilation (`cl:prog` / `cl:psetq` / `cl:go`) gives self- and mutually tail-recursive functions O(1) stack depth; `unwindCl` transforms eligible non-tail self-recursions into defunctionalized heap frames (holding only captured values, not closures); a def returning a `List` whose every such call has only a list cell in front of it, `x <> f(t)`, becomes a loop that links its cells forward and keeps no frames.
- **Origin mapping, optimization reports, and debug builds** — every emitted def (one `defbend` form: name, typed parameters, result type, body) carries a `:from` header option and a `<stem>.map.json` entry; `--report` explains why each optimization pass applied or declined per candidate; `--debug` and `src/backtrace.ts` translate SBCL backtraces directly back to Bend definitions.
- **Clean Common Lisp package hygiene** — avoids ANSI `CL` package symbol collisions (`bend-*`), disambiguates slot names like `p` (`*-p-slot`) and same-named sum types (`*-type`), emits `(declare (ignorable ...))`, enforces fixed inlining budgets by the weight of a body in the IR (24, and 96 after expansion; `LIMITS` in `src/pass/inline.ts`), and supports SBCL arenas via `--arena`.

## Many cores in one image

By default an emitted file stands alone: it carries the runtime, Base's data types, and every module it imports, in one package.

### The whole image in one run

`test/conformance.ts --modules <dir>` tests a core as emitted in the image at `<dir>`, using its `NAMES.json`. The `modules[].source` field is `"Base"` for Base, `bend-lib:<path>` for sources in the Bend library, or a path relative to `NAMES.json`’s directory otherwise.

`--image <manifest> <outdir>` emits every module of an image at once. It writes a file and package for each module, one for Base, and a shared runtime. The passes see every module's defs: a pair or a record another module's def returns comes back in values, and a small def of another module is inline. No interface is read or written.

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

- **`modules`** is in load order: a module comes after every module it imports, and every imported file is a module of the manifest. A `source` can be absolute, relative to the manifest's directory, or `bend-lib:<path>` relative to `BEND_LIB` (default: `~/.bend/lib`).
- **`id`** names the module's file, `<outdir>/<id>.lisp`, and its defs in the report. No two files of the image are one, `runtime.lisp` and Base's among them.
- **`runtime`** is the package of the runtime, written to `runtime.lisp`.

Every public function of every module is emitted with its public entry, and by default every def and data type of Base, called or not: nothing is left out because nothing in the image calls it. Pass `--prune-base` (or set `"prune": true` under `base` in the manifest) to emit into Base only the defs and data types reached by the manifest's modules — useful when shipping a self-contained library in a private Base package. A def is written in its module's file; an instance of a template (`List.contains` for one type and one function) is written in the file of the first module, in load order, whose defs reach it; a twin a pass makes is written after its def.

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

### What the optimization passes did (`--report`)

`--report` prints, after the `wrote …` line, one line for each candidate of each pass it names: a def that had the shape the pass looks for, and whether the pass applied there or which check stopped it. `--report` alone reports every pass it knows; `--report pairs,reuse` (or `--report=pairs,reuse`) only those; an unknown name is a usage error (exit 2). A line is:

```text
<pass> <Bend def> [<Lisp name>]: applied[, <detail>]
<pass> <Bend def> [<Lisp name>]: declined: <condition>
```

where `<Bend def>` is the def as its file names it (as in the `:from` header option) and `<Lisp name>` the def's name in the `.lisp`. The lines come in a fixed order, and the emitted `.lisp` and `.map.json` are identical with and without `--report`.

- `pairs` (pairs and `is Data` records taken apart): each pair or single-constructor `is Data` record parameter and result. Applied: a twin made, and what it takes apart or returns as values. Declined: parameter used whole, non-constructed loop update, no matching caller/consumer, or cap of 8 twins per def.
- `reuse` (record reuse): each parameter of an `is Type` record type of a def that reads fields and returns a record of that type. Applied: cell filled in and maker twin used. Declined: fields not read at head, no returning end makes one, another parameter already filled in, `@unsafe` def present, or `--arena`.
- `build` (string builder loops): loop parameters updated by prepending characters in tail position. Applied: characters written into a buffer.
- `fwd` (forward strings): defs prepending characters or strings in front of a self-call. Applied: pieces written forward into a buffer in a loop.
- `rebuild` (record rebuilt from its own fields): makes of a record from fields read off the same record in order. Applied: original record returned directly. Declined: fields out of order, or read from more than one record; a record that is not Data made more than once on a path, or in a function value.
- `frames` (heap frames): defs with non-tail self-calls. Applied: counts of self-calls moved to heap frames (and closures if any), calls left on stack, and whether a pair result passes through in two values; or, for a def whose every such call is a list cell in front of the result, `as list cells linked forward, no frames` with the calls in the loop and on the stack. A def whose depth some call names as a literal of at most 256 has a second line: `applied, N calls that name its depth: a twin that calls itself on the machine stack`; that twin, `<def>$st`, allocates no frame, and the def stays a frame loop for every other call. `BEND_EMIT_BOUNDED=0` makes no such twin.
- `pick` (`Bool.pick` as an `if`): calls of `Bool.pick` lowered directly to `if`.
- `loop` (a loop of several defs run by one of them): defs that call each other in tail position. Applied: the def that runs the loop alone, with the other defs' bodies in place of its jumps to them. Declined: bodies call more than one def of the loop, or no def can run it alone (an argument that is not a variable would be evaluated twice, or ahead of its read).
- `sink` (a small def's body at its call): each def with a call that passes a computed argument to a parameter the callee does not read on every path, where the callee is small, is no loop and does not call itself. Applied: the callees whose bodies took a call's place, each argument where the body reads it; and whether a call of the def itself now ends a path, which makes the def a loop. A call is left as it is, with no line, when the body reads the parameter twice on a path or in a function value, or when an argument every path reads calls the def.
- `peel` (strings read in place): string loops converted to fixnum index loops (`its string read in place`) or carrying cursors `(base, idx, end)` across callees, noting any remaining escape sites that materialize a slice.
- `sums` (sum state kept as a tag and fields): loops with a sum state that may be split into multiple values instead of a record. Applied: the parameters split and their value counts. Declined: too many slots, the record is still needed, or no round makes it anew.

A pass that reads a def's Lisp back (`pairs`, `reuse`, `build`, `fwd`, `peel`) declines a def whose Lisp has a `|` or `\` inside a symbol.

### Debug builds (`--debug`) and backtraces

`--debug` emits the same Lisp under `(declaim (optimize (speed 1) (safety 3) (debug 2)))` (including huge-body local declares). Every pass runs identically, so failures happen in the same code with the same `.map.json`, while SBCL retains call frames, shows arguments, and checks every declared type at run time.

In a `.map.json` entry, `file` is the module ID, not a path. Combined as `file:line`, it matches the second string in the function’s `:from` header option. `src/backtrace.ts` uses these maps to annotate SBCL backtraces and error messages (nothing added to the image):

```sh
bun src/backtrace.ts out/core.map.json < backtrace.txt       # translate every emitted symbol
bun src/backtrace.ts --frames out/ < backtrace.txt           # error + frames of emitted code only
```

```text
3: (BEND.BASIC::$SUM_LIST_GO [bend: sum_list.go basic.bend:23] (140737488355328 140737488355328) 140737488355328)
```

> Standalone emission bundles imported `.bend` modules into the emitted `.lisp` package; see [Many cores in one image](#many-cores-in-one-image).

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
- **Threads**: a concatenated string may be read by several threads of a host at once. The flat string is published by compare-and-swap. A function value is called at most once, as in Bend.
- **Loading the runtime again in a live image**: the runtime defines `make-bthunk`, `bforce`, `bpass`, and `beager` for code already loaded in a live image. Generated code does not call them. The marker for an uncomputed thunk is a load-time global, so reloading the same runtime preserves its identity. A function value kept by the host must not be called after a load of an incompatible runtime.
- **No duplicating non-`Data` values in `@unsafe` code**: an `@unsafe` def that may use a non-`Data` value (`is Type` record, `Array`, function, `Type` parameter) more than once on one path is refused because `Array` and `is Type` records may be updated in place. Base's `Array.fork` is emitted to signal when called.
- **`Nat` immediate cap (`2^48 - 1`)**: arithmetic past `281,474,976,710,655` signals `"bend: a Nat past the largest immediate 2^48-1"` rather than promoting to bignums.
- **The value is Bend's; where a limit is met may not be**: live Bend code is pure and has to end, so the order things are computed in changes no value, and when the Lisp returns it returns the value Bend defines (an `@unsafe` def is outside this, and so is a `Char` that is no Unicode scalar: a surrogate or a code point past `0x10FFFF` in a `String` reads back as `U+FFFD`). A difference confined to such a character is outside this promise and is counted separately by conformance. The Lisp computes an expression when control reaches it, as Bend's two compiled lanes do (JavaScript: `bend file.bend` on a `main` that returns `IO`; C: `bend file.bend -o x`): a constructor's field, every argument of every call, the initializer of a binding that is read and the next values a loop's round passes on are computed where they are written. Control does not reach an arm a `match` does not take, the body of a function value before it is called, the second operand of `Bool.and`/`Bool.or` once the first decides, or the side `Bool.pick` does not take: nothing there is computed. The emitter may leave out a value nothing reads (a small helper's body put at its call has an argument at the one place the body reads it, `--report sink`); it never computes one control does not reach. So on a call Bend's native build answers, the Lisp does not meet the `Nat` cap (the cap is the same, 2^48-1). Where the control stack or the heap is met is the Lisp's own. `bend file.bend` on a `main` that returns a value is the checker's normalizer, no lane: it computes by need and has no `Nat` cap, so it may answer where the Lisp and both lanes do not. What is to be computed only if it is needed is written as a function value, or in an arm of a `match`. [`test/fixtures/boundary.bend`](./test/fixtures/boundary.bend) has a def for each, asserted on the Lisp and on Bend's native build ([`test/boundary-native.test.ts`](./test/boundary-native.test.ts)).
- **Large modules**: SBCL compilation of very large crypto/ML packages works best with `--dynamic-space-size 4096` (or higher) and `--control-stack-size 512MB` when deep non-tail Bend recursions run.
- **SBCL-specific float primitives**: `F32.bits`, `F32.from_bits`, `F32.show`, `F32.read`, and `ieee-floats` use `sb-kernel` / `sb-int:with-float-traps-masked` / `sb-ext` under `#+sbcl` reader conditionals.

## Documentation & Tests

- Positioning, design philosophy, and why SBCL instead of Chez Scheme: [`docs/why-sbcl.md`](./docs/why-sbcl.md).
- Architecture refactoring & three-phase compiler roadmap (Chinese): [`docs/refactor-plan.md`](./docs/refactor-plan.md).
- Detailed architecture, lowering passes, optimizations, and BendHub sweep data: [`docs/techniques.md`](./docs/techniques.md).
- Compiler improvement suggestions (S1–S5), code references, and validation goals: [`docs/compiler-improvements.md`](./docs/compiler-improvements.md).
- Typed IR & records unboxing RFC: [`docs/ir-records-rfc.md`](./docs/ir-records-rfc.md).
- Arenas: what `--arena` does, when it can pay, why it is a manual flag: [`docs/arena.md`](./docs/arena.md).
- Memory model findings (arenas, `dynamic-extent`, Goose ideas): [`docs/memory-ideas.md`](./docs/memory-ideas.md).
- Open regex performance notes: [`docs/regex-open.md`](./docs/regex-open.md).
- SIMD fold experiment conclusions: [`docs/simd-fold-experiment.md`](./docs/simd-fold-experiment.md).
- Shipping a Bend library as a Common Lisp library: [`docs/cl-library.md`](./docs/cl-library.md).
- Benchmarks (JSON, markdown, CSV): [`bench/text/README.md`](./bench/text/README.md).
- Bend's source is the submodule `vendor/bend` (`github.com/nohzafk/bend`, one commit deep): `git submodule update --init` after a clone. To move to another Bend version, check out its commit in `vendor/bend`, update `BEND_VERSION`, and commit the new pin.

Run the full verification gate (TypeScript check, SBCL zero-warning compilation, SBCL runtime semantics tests, Bend-vs-SBCL conformance tests (against Bend's native build), and fixed generated variants):

```sh
./test.sh
# Control parallelism (default: half the cores, max 6):
JOBS=6 ./test.sh
# Unit & SBCL runtime tests only (45 s budget; four workers by default):
bun test/unit.ts
# One worker, equivalent to running bun test ./test:
UNIT_JOBS=1 bun test/unit.ts
```

`conformance.ts --debug` emits with `--debug` and translates SBCL error backtraces back to Bend via `src/backtrace.ts`. Fixtures can bound generated `Nat` values with `# conformance: nat-max <N> [<def> ...]` and exclude functions with `# conformance: skip <def> ... -- <why>`.

The comparison also bounds, by itself, the arguments that become a number of rounds. `describe()` marks a `Nat` parameter as *counting* when the def takes it apart as `0n` / `1n+p` and passes the predecessor back to a counting parameter (the same one, or one of another def; a parameter handed on as it is to a counting one counts too). The tool draws such a `Nat` at most 12 and says so in a line `counts rounds, Nat at most 12: f(n), ...`. A `U32` parameter is a *size* when the def makes a `Nat` of it with `U32.to_nat` (only arithmetic on the `U32` before it and on the `Nat` after it, as in `U32.to_nat(k >> 4n)` or `U32.to_nat(w) * 2n`) and passes that to a counting parameter, or when it is passed on, itself or under arithmetic, to a size. The tool draws a size at most 4096 (`sizes, U32 at most 4096: f(k), ...`). A `U32` that is only compared, only stored, or whose `U32.to_nat` is used as a value is not a size, and neither is one whose flow the def's own body does not show by that syntax (a def that counts down a local `Nat` made from the `U32` is not recognised). Both caps leave the other arguments as they were; a `nat-max` line (for `Nat`) or `# conformance: u32-max <N> [<def> ...]` (for `U32`) that names a def replaces the automatic cap of that def, one for every def does not. The same two marks sit on a *field* under a parameter, at most 3 fields deep, where the def takes the parameter apart (a `match`, or a destructuring binding of a tuple or a record) and the field flows as a parameter's would, or where the def hands the parameter, or a field holding it, on whole to a parameter that has marked fields: those carry over. For a type with several constructors the path names the constructor. A field of a list element, array or string is not marked, nor is a record handed to a def that does not take it apart. The tool caps such a field where it draws a value with that constructor, and the report names it as `f(a.nd)` (the field's name) or `f(p.1)` (a tuple's index); a `nat-max` or `u32-max` line that names the def replaces these caps too. Neither changes the emitted Lisp.

The reference is Bend's native build (`bend <file> -o <bin>`, then the binary): strict, with
the same `Nat` cap as the Lisp, the semantics the emitter promises. `bend <file>`, the
checker's normalizer, is not asked: it holds a `Nat` in unary, so a function whose values
pass some ten thousands overflows or hangs there, and it computes by need with no cap, so it
answers where neither the native build nor the Lisp does. The generated native driver reads
an empty command-line seed at run time and uses it to recover the case’s scalar values,
including the leaves inside collections and records. The seed changes none of the values
but keeps clang from specializing the compared calls to literal arguments. The driver
rejects a missing or nonempty seed.

The whole file is built and run once; if that fails, each function alone. The cases of a
function that fails alone are each asked alone when they are compared (the witness). A build
has 120 seconds (`--timeout S`); a run has 10 seconds for the whole file, 10 for one function
(`--fn-timeout S`) and 5 for one case: a run that succeeds takes under 3 seconds. A build
that fails does not fail the run: for the whole file, the functions are built one by one; for
one function, its cases are not run and a `NOT BUILT` line names it with the first line of
the error. If a driver is split to fit the native arity limit, answers from successful parts
still count even when another part fails. Witnesses and single-case timing runs can run in
parallel (`--case-jobs N`; set it to 1 for serial runs), but each pending run reserves one
of the function's available waits. One refusal does fail the run: bend's check rejecting
the driver of one function (`SOME PROOFS FAIL`) means the tool wrote a driver that is not
valid Bend, a fault of the tool (`HARNESS FAULT`), not a function bend cannot build.
Lisp runs stay sequential and keep their own time limits.

Those limits bound each child, not their sum: a file whose functions the native build cannot
finish pays a function's limit and its cases' limits for every one of them. `--budget S`
bounds the sum. Once S seconds have passed since the start, no further function is given to
the native build alone and no further witness is asked of it; their cases are counted as not
run, a `BUDGET` line says how many, and what already has an answer is compared.
`bench/hub-sweep.py --run` gives each unit 300 seconds.

### What the comparison counts

For each generated case, with the reference's answer from the run of the whole file, of its
function, or of the case alone:

| Bend's native build | the Lisp | counted as |
|---|---|---|
| a value | the same value | equal |
| a value | another value | `DIFF`, fails unless counted as `NOT A CHARACTER` |
| anything | an error that is no limit | fails, also on a case the native build did not run |
| a value | a limit | fails: `LIMIT WHERE BEND'S NATIVE BUILD ANSWERS` |
| no value | a limit | `LIMIT`: listed and counted, no failure |
| no value | a value | not run |

A limit is the `Nat` cap, the control stack, the heap (an `Array` too large to allocate with
it) or the case's time. A Lisp timeout where the reference has a value is a failure unless
one evidence-backed retry agrees with the reference. Reuse the witness's runtime, or ask
for the native case alone through the same reservation. If the run gave a value, count the processor time it used, without the build (its wall time on a busy machine is mostly waiting for a turn); if it actually timed out, use the single-case limit. A failed, unmeasured or
unasked run does not justify a retry. Retry only if eight times that runtime exceeds both
the ordinary Lisp case limit and two seconds; use eight times the runtime, capped at 60
seconds and not rounded to whole seconds.

After two native waits for a function, including whole-function runs, witnesses and timing
runs, the tool stops asking for missing native answers; cases it skips are `NOT ASKED` and
counted as not run. The cap never discards an answer or excuses a mismatch. The Lisp also stops asking new cases of a
function after two waits; an evidence-backed retry is for a case it already tried. A
witness costs one native build and up to five seconds to run.

A non-scalar character escape can match one character in the Lisp answer, but a difference elsewhere still fails. This mismatch, or the Lisp type error rejecting the character code itself, is `NOT A CHARACTER`: counted and listed once per function without failing. Identical complete answers still count as equal. The summary line ends `<n> differ, <n> not run, <n> limit, <n> not a character`.

### Failure records

A `DIFF` or a failed Lisp lane greedily shrinks the failing input and writes a self-contained record (`record.json` and `core/`) under `test/repros/<core>.<function>.<kind>/` (gitignored). Rerun a recorded failure on both lanes with:

```sh
bun test/conformance.ts --repro <record dir>
```

### Generated variants

In addition to fixed fixtures, `test/templates.ts` generates well-typed Bend programs across 8 templates (`untaken`, `pairs`, `once`, `module`, `build`, `reuse`, `rebuild`, `frames`) to stress-test pass interactions and cross-module (`--modules`) boundaries, shrinking failing template settings first and inputs second:

```sh
./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames] [--jobs J] [--cases C] [--keep]
```

## License

MIT (`LICENSE`). Bend's source under `vendor/bend/` carries its own license, `vendor/bend/LICENSE`.
