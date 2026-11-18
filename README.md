# bend-emit-cl

Compile pure [Bend 2](https://github.com/HigherOrderCO/Bend) packages into standalone, statically typed Common Lisp files.

`bend-emit-cl` loads a Bend entrypoint through the pinned Bend 2 checker (`vendor/bend`, a submodule at v2.0.40), runs Bend's type and termination checks, and emits a self-contained Common Lisp package (`.lisp`) with no external Lisp runtime dependencies.

## Features

- **Type-directed emission from checked Bend AST** — uses `Bend.book_load` and `Bend.book_valid` directly (no standalone parser, no JS reverse-engineering, erased proof/type parameters stripped cleanly).
- **Zero-dependency Common Lisp output** — emits an isolated `(defpackage ...)` with native SBCL declarations (`(speed 3) (safety 1) (debug 0)`), immutable `:read-only t` structs, unboxed arithmetic (`(unsigned-byte 48)` `Nat`, `(unsigned-byte 32)` `U32`, `single-float` `F32`), native `cons` lists, and boundary conversions (`host_in` / `host_out`).
- **Lazy semantics preserved without full thunking** — S-expression fixed-point strictness analysis (`sx_strict`) detects parameters only conditionally forced and delays non-trivial calls with once-memoized `bthunk`/`bforce`, while keeping self-tail loop accumulators strict to avoid thunk-chain stack overflow and short-circuiting `Bool.and`/`Bool.or` inside lexical scopes.
- **Fast immutable strings** — `(simple-array character (*))` backed by O(1) slice cursors (`bstr-slice`), copy-out on storage (`bstr-store`), binary rope concatenation (`bstr-cat`) at `>= 64` characters with iterative stack flattening, and loop register peeling (`peelCl`) that turns byte/char walkers into fixnum index loops without slice allocation, and carries a loop's string as a cursor (base, index, end) through the calls that only read it, walk it or return a suffix of it.
- **Tarjan SCC tail-loop compilation** — self-recursive and mutually tail-recursive functions compile to `cl:prog` / `cl:psetq` / `cl:go` state machines with O(1) stack depth.
- **Each function names its Bend def** — the line before every defun emitted from a Bend def is `;; bend: <def> <file>:<line>`, with `, <variant>` for a generated version of it (pairs split, pair result in two values, record filled in, string slice read in place, public entry); `<stem>.map.json` beside the `.lisp` holds the same for each function under its symbol's name. The file is relative to the core's directory when under it, else absolute (Base, hub and vendored modules). The runtime's functions have neither.
- **Clean Common Lisp package hygiene** — automatically avoids ANSI `CL` package symbol collisions (`bend-*` prefixes), disambiguates slot names like `p` (`*-p-slot`) and same-named sum types (`*-type`), emits `(declare (ignorable ...))` for unused match variables, and budgets inlining (`BEND_CL_INLINE_MAX` / `BEND_CL_INLINE_EXP_MAX`) so large modules compile under SBCL without heap exhaustion.

## Many cores in one image

By default an emitted file stands alone: it carries the runtime, Base's data types and every module it imports, in one package. For many cores loaded together, three options share what they have in common:

- `--runtime-package <pkg>`: the core uses the runtime of that package and carries no copy; `--runtime <outdir>` writes it once as `runtime.lisp`. The runtime's package is locked after loading.
- `--base-package <pkg>`: Base's data types are that package's, and with `--iface` Base's functions too; `--base <outdir>` writes it once as `base.lisp`.
- `--iface <dir>`: an imported module is not emitted again but referred to in its own package. Each emitted package leaves its interface in `<dir>` (the symbol and lazy parameters of every function, the symbol of every constructor and type), and an importer reads it, so a module is emitted after the modules it imports.

`test/conformance.ts --modules <dir>` tests a core as it is in such a directory.

## Requirements

- [Bun](https://bun.sh) (runs the TypeScript CLI and tests)
- [SBCL](https://www.sbcl.org) (tested with SBCL 2.6.8 and 2.6.9)
- The `bend` CLI of the version in `BEND_VERSION` (`$BEND`, `$BEND_TOOLCHAINS/bend-<version>/bin/bend`, or `bend` on PATH): the reference `test/conformance.ts` compares against. `./test.sh` fails without it; `SKIP_CONFORMANCE=1 ./test.sh` skips the comparison and says so on its last line.

## Quick Start

```sh
# Emit a Bend module to Common Lisp
./src/cli.js path/to/core.bend ./dist

# Compile and call from SBCL
sbcl --noinform --non-interactive \
  --eval '(compile-file "dist/core.lisp")' \
  --load dist/core.fasl \
  --eval '(print (bend.core:my-fn 42))'
```

## CLI Reference

```text
usage: bend-emit-cl <core.bend> <outdir> [options]

Options:
  --package <pkg>         Lisp package name (default: bend.<stem> or parent dir for core.bend)
  --base-package <pkg>    Share Base data types under this Lisp package; with --iface, Base's functions too
  --runtime-package <pkg> Use the runtime of this Lisp package; the core carries no copy
  --runtime <outdir>      Write that package as <outdir>/runtime.lisp and stop (with --runtime-package)
  --iface <dir>           One package per Bend module: read the imports' interfaces from <dir>, write this core's there
  --base <outdir>         Write Base's data types and functions as <outdir>/base.lisp and stop (with --base-package, --iface)
  --report [<passes>]     After writing, print a line per candidate of each pass named (comma-separated;
                          default: all of eager, pairs, reuse, build, fwd, rebuild, frames, pick, peel):
                          whether the pass applied, or what stopped it
  --arena                 Run each public function in an arena (SBCL), where its types allow it
  --debug                 Compile for tracing a failure back to Bend: safety 3, debug 2, speed 1, every
                          pass as without it; with --runtime, a runtime for such cores
  -V, --version           Print tool and pinned Bend version
  -h, --help              Show this help text
```

Environment variables:

- `BEND_LIB`: BendHub package cache directory (defaults to `~/.bend/lib`).
- `BEND_CL_INLINE_MAX`: maximum emitted body length eligible for `(declaim (inline ...))` (default `400`).
- `BEND_CL_INLINE_EXP_MAX`: expanded inline budget ceiling (default `3 * BEND_CL_INLINE_MAX`).
- `BEND_CL_REUSE=off`: make a new record where a function would fill in the `is Type` record it took apart (see `docs/techniques.md`).
- `BEND_CL_BUILD=off`: build a loop's string with a rope node per character instead of a buffer (see `docs/techniques.md`).
- `BEND_CL_FWD=off`: emit a function that puts characters or strings in front of a call to itself as that call, a stack frame and a rope node per piece, instead of a loop that writes them into a buffer (see `docs/techniques.md`; `--report fwd`).
- `BEND_CL_FRAMES=stack`: leave a function that calls itself and then goes on with the answer as a frame of the Lisp control stack per call; `BEND_CL_FRAMES=closure`: keep its waiting calls on the heap as one closure each instead of the values each one needs (see `docs/techniques.md`; `--report frames`).
- `BEND_CL_REBUILD=off`: make a record where a function makes one from the fields it just read off a record of the same constructor, in order, instead of handing back that record (see `docs/techniques.md`; `--report rebuild`).
- `BEND_CL_PAIRS=heap`: keep every pair in a `tuple` instead of taking pairs apart into multiple values; `BEND_CL_PAIRS=shallow`: take a pair apart one level only, leaving a component that is itself a pair (as in `A & B & C`) a `tuple` (see `docs/techniques.md`).

### What the optional passes did (`--report`)

`--report` prints, after the `wrote …` line, one line for each candidate of each pass it
names: a def that had the shape the pass looks for, and whether the pass applied there or
which check stopped it. `--report` alone reports every pass it knows; `--report eager,pairs`
(or `--report=eager,pairs`) only those; a name it does not know is a usage error (exit 2).
A line is

```text
<pass> <Bend def> [<Lisp name>]: applied[, <detail>]
<pass> <Bend def> [<Lisp name>]: declined: <condition>
```

where `<Bend def>` is the def as its file names it (as in the `;; bend:` origin lines) and
`<Lisp name>` the defun's name in the `.lisp`. Where a candidate is finer than a def (a
parameter, a call site), the detail or the condition names it by its Bend name. A def that
never had a pass's shape gets no line for it. The lines come in a fixed order, and the
emitted `.lisp` and `.map.json` are the same with and without `--report`.

- `eager` (eager arguments): each parameter the strictness pass makes lazy. Applied: no call
  passes it a thunk, so it is read as a value. Declined: the first call that passes one, and
  why its argument is no cheap one (`argument for x at the call in g is not cheap: it calls
  deep`), or `BEND_CL_EAGER=off`, or `--iface`.
- `pairs` (pairs taken apart): each pair parameter and pair result. Applied: a twin made, and
  what it takes apart or returns as values. Declined: the parameter is used whole (and where),
  the loop sets it to a value that is no pair made there, no call passes it a pair made at the
  call or takes the result apart, the body makes no pair, the cap of 8 twins per def, or
  `BEND_CL_PAIRS=heap`.
- `reuse` (record reuse): each parameter of an `is Type` record type of a def that reads one of
  its fields and returns a record of that type it builds. Applied: the cell it fills in, and
  the maker's twin it hands it to. Declined: the body does not start by reading its fields,
  no end of the body makes one, another parameter is already filled in, the core has an
  `@unsafe` def, no def of the core returns a record it makes, `BEND_CL_REUSE=off` or
  `--arena`.
- `build` (string builder loops): each parameter of a loop that a call of itself in tail
  position sets to a character in front of something. Applied: the characters go into a
  buffer. Declined: a call passes it on as it is, or something other than a character in
  front of it, or a character in front of something else (`it is lazy` when that is the
  parameter forced), a call reads it to compute the character, a round reads it otherwise, a
  value the loop returns reads it in a lambda or a thunk, the loop is shared by defs that
  call each other in tail position, another pass already made the loop, or
  `BEND_CL_BUILD=off`.
- `fwd` (forward strings): each def with a character or a string in front of a call of
  itself, or of a name bound to one. Applied: the pieces are written forward into a buffer, in
  a loop. Declined: a value it returns uses the call other than as the string after the
  pieces (a value the source does not name is `a value it computes on the way`), the call's
  result is read elsewhere (a test), a path does not end in the name bound to the call, a
  second call while that name holds one, no value it returns ends the string, its Lisp
  already holds a name the pass gives its own variables (a def named `fb`), or
  `BEND_CL_FWD=off`.
- `rebuild` (a record rebuilt from its own fields): each make of a record all of whose
  fields are names bound to fields read off records. Applied: the record made is the one read
  (`the P made from a, b is o itself`). Declined: the fields are not in the order read, are
  read from more than one record, or `BEND_CL_REBUILD=off`. A make from the fields of another
  constructor's record gets no line: the pass could never hand that record back.
- `frames` (heap frames): each def that calls itself where the call is not a loop's round.
  Applied: how many calls of itself went to the heap, how many of those as closures, how many
  stay on the stack, and whether a pair result goes through as two values. Declined: no value
  it returns holds the call (its result is bound to a name or tested first), the call is under
  a form the pass does not know to evaluate it (a lambda, a thunk, a test, `and`), or
  `BEND_CL_FRAMES=stack`.
- `pick` (`Bool.pick` as an `if`): each def that calls `Bool.pick`, one line for the calls
  that became an `if` (`applied, its 2 calls of Bool.pick are ifs`) and one for each reason
  some stayed calls: `BEND_CL_PICK=call`.
- `peel` (strings read in place): each loop over a string. Applied: `its string read in
  place` (an index loop, no slice per character), or `string s carried as a cursor through
  g, h` with the callees that take the cursor, and `; a slice made where it is …` for each
  kind of use that still needs the string itself (`returned`, `put in a list`, `passed to
  f, which takes no cursor there`). Declined: the string is not a parameter that never holds a
  thunk, the loop sets it to a string it did not read from it, a closure reads the loop's own
  string, it is used inside a form the pass does not follow, a callee it steps through gives
  back a suffix only through a variant past the cap of cursor variants per def, or the loop is
  shared by several defs.

A pass that reads a def's Lisp back (pairs, reuse, build, fwd, rebuild, peel) declines a def whose
Lisp has a `|` or `\` inside a symbol: `a symbol in its Lisp holds | or \, which the pass
cannot read back`.

`test/fixtures/report.bend` has a def for each of eager, pairs and reuse, and
`test/fixtures/report_passes.bend` for build, fwd, rebuild, frames and pick, and
`test/fixtures/cursor.bend`, `cursor_suffix.bend` and `cursor_cap.bend` for peel;
`test/report.test.ts` holds their lines.

### Debug builds (`--debug`) and backtraces

`--debug` emits the same Lisp under another policy: the file's
`(declaim (optimize (speed 3) (safety 1) (debug 0)))` becomes
`(declaim (optimize (speed 1) (safety 3) (debug 2)))`, and a huge body's local declare keeps
`(safety 3) (debug 2)` too. Nothing else changes: every pass runs as without it, so a failure
happens in the same code, and the `.map.json` is the same. Without `--debug` the output is
byte for byte what it was before the option existed.

What it buys: SBCL keeps a frame for each function that is called (with `debug 0` a function
that tail-calls another leaves no frame, so the def where an error was signalled is often
missing from the backtrace), shows its arguments, and checks every declared type at run time,
so a wrong declaration of the emitter signals where it is instead of being trusted. A def SBCL
inlines into its caller still has no frame of its own; the caller's frame stands for it.

What it costs: on the `json` bench core, SBCL compiles the core 16% slower (420 → 485 ms), the
fasl is 38% larger, and a workload runs about 35% slower (`json-doc` 39.5 → 52.5 ms), allocating
the same.

With `--runtime-package`, the runtime's `declaim` is global once loaded and would be the
core's policy, so a `--debug` core carries its own policy line and stops at compile and load
time unless its runtime was written with `--runtime <outdir> --runtime-package <pkg> --debug`
(which defines `*debug-runtime*`). A core emitted without `--debug` and loaded after a
debug runtime compiles under the runtime's debug policy, since it carries no policy line.

`src/backtrace.ts` puts the Bend origin after each emitted function's name in a backtrace or
an error message, from the map files only (nothing is added to the image):

```sh
bun src/backtrace.ts out/core.map.json < backtrace.txt       # every name, translated
bun src/backtrace.ts --frames out/ < backtrace.txt           # the error and the frames of emitted code
```

A path that is a directory stands for every `*.map.json` in it. A name is translated where SBCL
prints it package-qualified (`BEND.ARENA::$FILL`, `BEND.ARENA:BEND-FILL`) and the map of that
package has it, and unqualified when it starts with `$` and one map has it:

```text
3: (BEND.BASIC::$SUM_LIST_GO [bend: sum_list.go basic.bend:23] (140737488355328 140737488355328) 140737488355328)
```

The public entries are in the map (`public entry`); the runtime's functions (`NAT-CHK`,
`BSTR->STRING`, ...) and the Base functions the runtime implements are in no map, since they come
from no Bend def: `--frames` keeps their frames, untranslated, when their package has a map.
`translate`, `emittedFrames`, `readMap` and `readMaps` are exported for a harness.

> Imported `.bend` modules are bundled into the emitted `.lisp` package unless `--iface` is given; see [Many cores in one image](#many-cores-in-one-image).

## Library API

```ts
import { emitCl, describe } from "bend-emit-cl";

const { lispPath, exports, pub } = await emitCl("src/core.bend", "dist", "my.core");
const info = await describe("src/core.bend");
```

- **`emitCl(corePath, outDir, pkgOverride?, opts?)`**: `opts.debug` is `--debug`, `opts.arena` is `--arena`, `opts.report` is `--report`'s pass list. Validates the Bend book, checks for `TODO` holes and unsupported foreign/law calls, and writes `<stem>.lisp` inside `outDir`. Returns `{ lispPath, exports, pub }`.
- **`describe(corePath)`**: returns `{ fns, adts }` metadata describing each public pure function's live/erased parameter counts, parameter/return `Ty` descriptor tree, and ADT constructors/accessors.

## Type & Runtime Mapping

| Bend Type | Internal Lisp Representation | Host / Public Boundary |
|---|---|---|
| `Nat` | `(unsigned-byte 48)` fixnum (`bend-nat`, capped at `2^48 - 1`) | Integer `0 .. 2^53` via `nat-in` |
| `U32` | `(unsigned-byte 32)` (`bend-u32`, mod `2^32`) | `(unsigned-byte 32)` |
| `F32` | unboxed IEEE 754 `single-float` | `single-float` |
| `Char` | fixnum Unicode code point | fixnum code point |
| `Bool` | `nil` (`False`) / `t` (`True`) | `boolean` |
| `String` | `bend-str` / `bstr-slice` / `bstr-cat` rope | Flat `(simple-array character (*))` via `str-in` / `bstr->string` |
| `List<T>` | Native CL `cons` / `nil` | Proper list |
| `Sigma<A, B>` | Immutable `tuple` struct `(make-tuple fst snd)` | Immutable `tuple` struct |
| `Cmp` | Singleton structs `+lt+`, `+eq+`, `+gt+` (`bend-cmp`) | `bend-cmp` |
| `Array<T>` | Power-of-two mutable vector with masked index (`& (len-1)`) | CL simple-vector |
| User ADTs | Immutable `:read-only t` `defstruct` + `+ctor+` singletons + `deftype` union | Immutable struct / singleton |
| `IO<...>` | Skipped at public export boundary (pure core only) | — |

## Scope & Constraints

- **Pure Bend cores only**: top-level `IO` functions are omitted from exports, and live calls to FFI/foreign definitions or unfilled `law` obligations (`Array.atomic.add`, etc.) raise an explicit compiler error.
- **Not supported: duplicating a non-`Data` value in `@unsafe` code.** An `@unsafe` def that may use a value of a type that is not `Data` (an `is Type` record, an `Array`, a function, a type parameter declared `Type`) more than once on one path is refused: `@unsafe def f uses x (T) more than once: duplicating a non-Data value is not supported`. Arrays and `is Type` records are updated in place, so the second use would see the first one's writes. `@unsafe` for mutual recursion, or on `Data` values, is fine. Base's `Array.fork`, which breaks the rule, is emitted as a function that signals when called.
- **`Nat` immediate cap (`2^48 - 1`)**: arithmetic past `281,474,976,710,655` signals `"bend: a Nat past the largest immediate 2^48-1"` rather than promoting to bignums (keeping internal arithmetic fixnum-fast on 64-bit SBCL).
- **Large modules**: SBCL compilation of very large crypto/ML packages works best with `--dynamic-space-size 4096` (or higher) and `--control-stack-size 512MB` when deep non-tail Bend recursions run.
- **SBCL-specific float primitives**: `F32.bits`, `F32.from_bits`, `F32.show`, and `F32.read` use `sb-kernel` / `sb-int:with-float-traps-masked` / `sb-ext` under `#+sbcl` reader conditionals (and fall back cleanly where portable).

## Documentation & Tests

- Detailed architecture, lowering passes, optimizations, and BendHub sweep data: [`docs/techniques.md`](./docs/techniques.md).
- Compiler improvement suggestions, code references, and validation goals: [`docs/compiler-improvements.md`](./docs/compiler-improvements.md).
- Speed and allocation of emitted code on three BendHub packages (JSON, markdown, CSV), one emitter or two side by side: [`bench/`](./bench/README.md).
- Bend's source is the submodule `vendor/bend` (`github.com/nohzafk/bend`, one commit deep): `git submodule update --init` after a clone. To move to another Bend version, fetch and check out its commit in `vendor/bend`, write the version to `BEND_VERSION`, and commit the new pin.

Run the full verification gate (TypeScript check, SBCL zero-warning compilation, SBCL runtime semantics tests, and Bend-vs-SBCL byte-for-byte conformance tests):

```sh
./test.sh
# or:
bun test
```

`./test.sh` runs each fixture with `--modes all`: the core is emitted again with each optional pass off (`BEND_CL_PICK=call`, `EAGER=off`, `BUILD=off`, `FWD=off`, `REBUILD=off`, `REUSE=off`, `PAIRS=heap|shallow`, `FRAMES=stack|closure`, `INLINE_MAX=0`), one at a time, four pairs together (`eager+pairs`, `pick+eager`, `pairs+frames`, `eager+inline`: one pass's output is the other's input) and all at once, and its answers must equal those of the Lisp with every pass on. `--modes every-pair` runs each two of the nine single switches together (36 modes, about three times as long), on demand.

`conformance.ts --debug` emits the core, and each mode, with `--debug`. Its Lisp driver then writes each case's error with the backtrace where it was signalled, and the report shows it under the case it belongs to: a `DIFF` or `MODE DIFF` whose Lisp answer is an error, and a `LISP LANE FAILED` line (for a failure no case caught, SBCL's own backtrace). The backtrace is translated by `src/backtrace.ts` and cut to the frames of emitted code. Without `--debug` the driver and the report are as before. `test/debug.test.ts` checks it on a core whose Lisp signals in Base's `Array.fork`.

Each comparison ends with a `summary` line: the core's functions, how many were compared and why the others were skipped, and its cases, equal, differing, and not run by bend. `./test.sh` prints those lines and their total. A core with no function compared fails.

`JOBS=<n> ./test.sh` sets how many parts run at once (default: half the cores, at most 6; `JOBS=1`: one after another). The unit tests (`bun test ./test`) and the fixtures run as one pool of `JOBS`, then the variants with `--jobs $JOBS`; each part is mostly one bun process waiting on one SBCL or bend, so about `JOBS` cores are busy (`test/report.test.ts` runs 8 emits at once for a few seconds). Each part's output is held and printed whole, in the order of the list in `test.sh`, and the variants' in their order too, so the `summary` and `total:` lines are the same for every `JOBS` (but for the `.variants/run-*` directory name). A part that fails does not stop the others: all are printed, then `./test.sh` exits 1 before the variants. Conformance runs on cores of one directory may run at once: each writes its bend driver beside the core as `_conform_<pid>_<random>.bend` and removes it at the end (`test/conform-concurrent.test.ts`).


A fixture states the Nats its functions are meant for with `# conformance: nat-max <N> [<def> ...]` (no def named: all of them); a generated Nat above `N` becomes `N`, and a name that is not a public function of the core fails the run. It is for counts bend's interpreter cannot finish (its stack, or minutes of work), not for hiding a Lisp failure.

A function whose parameters or result hold an `F32` is answered by bend's native build (`bend -o`), since `bend <file>` leaves F32 operations as terms; every other function by `bend <file>`. A native build that fails fails the run. A function with no parameters is called once.

A fixture leaves functions out with `# conformance: skip <def> [<def> ...] -- <why>`; each is counted as skipped, with that reason, in the summary.

### Failure records

A failing comparison leaves a record. For each failing function and each kind of failure (`diff`: bend against the Lisp; `mode-diff`: a mode against every pass on, once per mode; `lisp-fail`: a case the Lisp lane cannot run, with every pass on or in a mode), the first failing case is shrunk and written to `test/repros/<core>.<function>.<kind>[.<mode>]/` under the checkout's root (a name already taken gets `.2`, `.3`, ...). The report prints a `RECORD <kind> [<mode>] <function>: <dir>` line for each, with the shrunk input and both lanes' answers on it. A case bend cannot run, and a harness fault, make no record. `test/repros/` is gitignored; records stay until a person removes them.

A record is `record.json` and `core/`: a copy of the core and of every local module it imports (`import ./...`), so it reruns after the fixture changes. Under `--modules`, the core comes from an emitted package set: the record names the original paths instead, with `selfContained: false` and a note saying so. `record.json` holds the function, the kind and mode, the mode's `BEND_CL_*` settings (`env`), the reference (bend, or its native build for an F32 function), the seed and `--cases`, the original and the shrunk input (each as the harness's values in JSON, a constructor written as its key and an F32 as its bits, as the bend arguments, and as the call each driver wrote), both lanes' answers on each, how the shrinking went, the emitter's commit with a dirty flag, and the bend version.

Shrinking is greedy: from the failing input, every input one step smaller is tried, and the first that still fails the same way is kept, until none does (a local minimum). A step keeps the type and the generator's domain (a fixture's `nat-max` too): a number moves toward 0 (to 0, then by halves of the distance, then by 1), a Char toward the generator's first character, a Bool toward False, a Cmp toward LT, a list or string loses all, half, or one of its elements, or has one made smaller, a pair or constructor has a part made smaller, and a constructor may become a part of its own type or the least value of a constructor with fewer fields. Fails the same way means the same kind on the same two lanes, that function alone; a candidate bend cannot run (or that times out) fails no comparison with bend. Each round runs every candidate in one driver per lane, and each alone when that driver fails. The budget per record is 100 rounds or 120 seconds, whichever comes first; past it, the smallest failing input found so far is recorded and the report says the budget ran out. A run with no failure shrinks nothing.

`bun test/conformance.ts --repro <record dir>` reruns a record's shrunk case from its own copy of the core, on the lanes of its kind (the reference and the Lisp, or every pass on and its mode), prints both answers, and exits 1 while it still fails, 0 once they agree, and 2 when bend cannot run the case. `test/repro.test.ts` checks records, shrinking and `--repro` on the fixtures in `test/repro-fixtures/`, which `./test.sh`'s conformance loop does not run.

### Generated variants

Besides the fixtures, the harness runs programs written by templates (`test/templates.ts`). A variant is a template, its settings and a seed; its name, `<template>:<setting>=<value>,...:<seed>`, is written in the header of every file it writes and writes it again byte for byte (`bun test/variants.ts --write <name> <dir>`). Each setting's values go from the smallest or simplest to the largest; the seed picks only constants. The templates:

| Template | What it writes | Settings, smallest first |
|---|---|---|
| `untaken` | A branch whose untaken arm holds work that would hang or fail if evaluated: a loop to 4·10⁹ (`spin`), a recursion 4·10⁹ deep (`deep`), or 2¹⁰⁰, past the Lisp's immediate Nat (`overflow`). Its size is computed from the condition, so the arm is cheap when taken. | `form`: match-bool, pick, match-list, match-maybe; `slow` (the arm with the work): second, first; `cond`: param, computed; `work`: spin, deep, overflow; `inarg` (the work is an argument of a function that branches and does not use it on that path): no, yes |
| `pairs` | A linear pair `A0 & A1 & ...` updated each round, carried as a loop's state or captured by a closure. | `depth` (number of `&`): 1, 2, 3; `elem`: u32, nat, string, list, pair (`U32 & U32`), mixed; `shape`: right, left (`(U32 & A0) & ...`); `carrier`: loop, lambda, fnvalue (a function returns the closure), loop-lambda (each round goes through a closure) |
| `once` | A value used at most once, consumed differently on each branch: taken apart and made anew by another function, passed whole, updated, or rebuilt as it was. | `kind`: rec (`is Type`), pair, array; `branches`: 2, 3, 4; `rot` (which operation each branch does): 0 to 3; `payload` (its field or element type): u32, string, list; `loop` (the branch runs in a loop): no, yes |
| `module` | A main module that imports a local module and calls it. | `cross` (what crosses): pair, record (`is Type`), fnvalue, unused (an argument the callee does not use on one path); `hops`: 1, 2 (lib imports deep, which owns the definitions); `dir`: same, sub (`./sub/lib.bend`) |
| `build` | A string built one character at a time: in front of an accumulator a loop reads only at its return (String Builder Loop Pass), or in front of a call on the rest (Forward String Pass). | `start` (what the string starts as): empty, short (a literal), slice (a few characters skipped into a long literal); `chars`: ascii, two, four (bytes in UTF-8, always Unicode scalars); `reads` (of the accumulator, or the start, at the return): once, twice; `accs`: 1, 2 (a second accumulator, or a second character in front of the call); `form`: loop, fwd; `wrap` (the result in a pair): no, pair |
| `reuse` | An `is Type` record or an Array taken apart and made again (Cell Reuse Pass), and two of the same text bound at once, one of them updated. | `kind`: rec, array; `ctor` (the constructor's name): same, other (`Mk`); `field` (the record holds an Array too): u32, array; `bind` (x and y bound to equal records, x bumped, y read): one, two; `init` (their text): call (`mk(k)`), literal (the constructor, or `Array.new`); `carry`: direct, loop; `maker` (bump ends in a call of a maker, whose twin fills in its cell): make, twin |
| `rebuild` | A record taken apart and made again from its own fields, as it was or (picked by a parameter) with fields changed (Rebuild Pass). | `kind`: data, type; `fields`: 2, 3; `change`: none, one (one field), swap (the first two swapped), all; `where`: plain, loop (each round), frames (in front of the call on the rest of a list); `mod` (the type and its functions in `lib.bend`): same, other |
| `frames` | A self call whose pair result a hole takes apart into a cons or a constructor (Heap Frames Pass). | `depth`: 1 (`L & U32`), 2 (`L & U32 & U32`); `into` (L): list, ctor (a user type); `capture` (what the hole reads besides the pair): none, one (x), two (x and a value computed before the call, in an order that matters), closure (the hole returns a closure that reads the pair when run) |

Every program must pass bend's checker (`bend <main> --check-only`); one bend rejects is reported as `GENERATOR FAULT <variant>` and fails the run. Each variant is written under `.variants/` (gitignored), run with `--modes all` and `--seed <its seed>`, and a variant of more than one file (`module`, `rebuild` with `mod=other`) is also emitted one package per module (`--iface`, runtime and Base shared, as `harness/gen/emit-all.ts` does) and run with `--modules`.

A variant that fails is shrunk by its settings first: each setting in turn moves one step toward its smallest value, and the change is kept while the variant fails the same way (its first failure: the same kind, mode and function, in the same run), until no single step still fails. The last variant is run again with records on: the harness shrinks its input as above, and `record.json` holds `variant`, with the template, settings, seed, the variant the shrinking started from, and the failure. `conformance.ts --no-record` names each failure (`NOT RECORDED <kind> [<mode>] <function>`) without shrinking or writing it; `--variant <json>` puts that JSON in the records.

`./test.sh` runs a fixed set (`test/variants.ts --fixed`: two to four variants of each template), and counts its summary lines in the total as it does the fixtures'. `./variants.sh` runs many:

```sh
./variants.sh [--seed S] [--count N] [--template untaken,pairs,once,module,build,reuse,rebuild,frames] [--jobs J] [--cases C] [--modes all|every-pair|none|<mode>,...] [--keep]
```

`--count` variants of each template (25), drawn from `--seed` (a random one when not given; the first line names it), six at a time by default (`--jobs`), 10 cases each, each one's lines printed whole in the variants' order. A passing variant prints `ok <name>` and its summary lines; a failing one its reports, its shrinking and its records, and a `VARIANT FAILED` line at the end. Exit 1 if any variant failed. `test/variants.test.ts` checks the settings shrinking on a planted fault.

## License

MIT (`LICENSE`). Bend's source under `vendor/bend/` carries its own license, `vendor/bend/LICENSE`.
