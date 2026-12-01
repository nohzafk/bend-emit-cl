# The whole image in one emission: how it sits in the code

The design is `docs/emit-shape-rfc.md`. These notes say where each part of it is in the code
and how they fit together. `bend-emit-cl --image <manifest> <outdir>` is the
command; `README.md` has the manifest's format.

## The book

`src/frontend/load.ts` reads a manifest (`manifestRead`) and loads every module into one book
(`imageLoad`). A module's definitions have the keys `<module id>:<name>`, whatever directory
the source is in: `Bend.parse_book` takes the namespace as an argument, where Bend's own
`book_load` derives it from the path, which must then be made of plain names. Base's keys have
no module.

An instance of a template has the template's key and a number, `List.contains~3`. The number
counts over the whole book, so an instance's name in an image is not the name it has when a
module is emitted alone.

The loader does not fetch: an import by a package's name (`name@version/file.bend`) is read
from the names Bend has cached in its library, and refused with a message when the name is not
there. Bend's own loader would fetch it.

`manifestRead` refuses a manifest two of whose files are one: the runtime's (`runtime.lisp`),
Base's, and each module's `<id>.lisp`, compared without case; and one where a file, or the
map beside it, is a directory of another file. `imageLoad` refuses a module that
imports a module the manifest lists after it: the files are loaded into Lisp in that order.

## Who owns what

| thing | module |
|---|---|
| a def, a type, a constructor | the module of its key; Base for a key without one |
| an instance (`~N`) of a template, Base's or a module's | the module whose defs reach it first, modules taken in the manifest's order, Base first |
| a twin a pass makes | its def's module |

`emitCl` roots every public function of every module, and by default for Base every def that runs and
that the runtime does not have. With `--prune-base` (or `base.prune: true` in the manifest), Base defs
are not seeded as roots: only Base defs reached from the manifest's modules are emitted, and Base's
reachable non-template defs are still visited ahead of module defs so any template instance Base calls
stays in Base. One traversal orders the defs, callees first; it is seeded with
Base's defs and then each module's, in the manifest's order, and it notes for each def the root
whose traversal met it first (`metFrom`). The defs are then put together by module, each
module's in the traversal's order. An import is of an earlier module, so a def's callees are in
its own module or in an earlier one, and the file of a module needs nothing of a later file.

## Names

The passes analyse definitions from all modules in the same unit. A name gets its package
only where it is written. `C.IMAGE` (`src/codegen/naming.ts`, `Image`) holds the modules,
each def’s module and name there, and the module being written, `at`.

- `name_id("$", key)` assigns one flat name for each def of the book, different for
  every def. The tables keyed by a Lisp name (`INLINE_FNS`, `PAIR_TWIN_KINDS`, `C.FL.ids`, the
  origins, the report) use it.
- `fnSym(key)` is the symbol written for a def: its name in its module (`$step`: `$` and the
  key's name without the module, a number after it when the module has that name already), with
  `<package>::` in front from another module. A twin's name is its def's with the suffix its
  flat name has (`imageTwin`). Outside an image `fnSym` returns the flat name. The printer
  (`src/codegen/print.ts`, `src/codegen/print-def.ts`) and the form (`src/codegen/form.ts`)
  call it.
- `ctorName` and `typeName` take a constructor's or a type's symbol from its module's table
  (`imageTab`, made as `symtab` makes the one table of a module emitted alone: the module's own
  names after the runtime's), and leave the package off in the owning module. So two modules
  that each have a record `Out` both have the plain symbol `out` in their own packages.
- A def is lowered and printed with `at` set to its module: the lowering keeps text of what it
  binds. While the passes run `at` is null and every name is written with its package; the
  two places that test a symbol's text for `$` or `make-` take the package off first
  (`symBare`, called from `pass/loops.ts` and `lower/emit.ts`). `inlineCallsIn` (`lower/arena.ts`) reads
  the calls of a printed body back to their flat names with `imageFlat`.

`bench/score-names.ts` takes two image directories with `--against` and compares every name
hand-written Lisp can refer to.

## The file of a module

`writeUnit`, inside `emitCl`, writes one file: the package and its exports, the structures,
the tables of literal matches, the defs, the public entries, and the origin map. A program has
one unit. An image has one for Base and one for each module, with `at` set to it:

- **structures**: every data type of the module, used or not; Base's file has those of Base
  that are structures of their own (or, with `--prune-base` / `base.prune`, only the Base data
  types reached from compiled defs, public module signatures, module ADT fields, and transitively
  their own fields and type arguments).
- **defs**: the module's, in the traversal's order.
- **tables**: those its defs read. A table's name is made of its contents, so two modules that
  read equal tables each define it in their own package.
- **public entries**: of the module's own public functions, named by the def's name without
  the module.

Cheapness and totality checks recognize cross-module constructors just as they recognize
local ones.

`C.REUSED` holds the constructors whose cells are written, not their symbols: a symbol is one
module's.

## What an image leaves beside its files

- **`runtime.lisp`**: the shared runtime in the manifest's package. The image's debug setting applies to this file as well as to Base and the modules.
- **`NAMES.json`**: the runtime's package and file; then Base and each module in load order,
  with its file, package, source, and the symbols of its public functions, constructors and
  data types. A source is `"Base"` for Base, `bend-lib:<path>` for sources in the Bend library,
  or relative to the directory of `NAMES.json` otherwise. `test/conformance.ts --modules <dir>` reads it:
  it requires the file, finds the module by its source, loads the files up to the module's own, and
  `namesLoad` makes `ctorName` and `typeName` answer for the module described alone as they
  do in the image.

## Budgets and switches

- **`HUGE_UNIT_DEFS`.** A unit with more defs than this keeps a def called once out of line.
  In an image the count is per module (`decide` takes a test of a def).
- **Cell reuse and `@unsafe`.** Reuse is off for the whole image if any module can reach an
  emitted `@unsafe` def (`reached` in `emitCl`). A Base def like `Array.fork` does not
  count when no module calls it. An `@unsafe` def that runs as a template of the emitter does
  not count: `Array.get_unchecked` is the only one. Its element type is `Data`, and its
  template gives the array back and reads one element, so no non-`Data` value is used twice;
  `@unsafe` there is for the index the caller promises is in range. An `@unsafe` def that
  gets a template and is not in `UNSAFE_TEMPLATES` (src/emit-cl.ts) stops the emit.
- **Arenas.** `--arena` applies to the whole image. Eligible public entries dispatch through
  the shared runtime's arena support, and cell reuse is off for the whole image.

## IR ownership and printing

`Def.module` and `Unit.modules` are filled from `C.IMAGE`, and the validator checks one against
the other. The printer reads `C.IMAGE.owner`, not the def.

## What an emission of the image costs

Measured on host-app's image (81 modules, 36,000 defs), bun 1.4.5, a machine with 36 GB.

- Time: 7.3 s without `--report`, 8.4 s with it. The cursor pass was 4.2 s of 9.4 s while it
  scanned every def each round of its tables; a def with no parameter that can be a cursor is
  now scanned once, and the pass is 0.9 s.
- Peak resident memory: 4.4 to 4.8 GB without `--report`, 6.1 GB with it.
- What is live, read after a forced collection at each stage: 0.5 GB when the book is loaded
  and checked (Bend's terms, which hold a closure per binder), 0.8 GB after `file_book`,
  1.27 GB when the defs are in order with their terms flattened, 1.5 GB at the end. The two IR
  phases of every def add 0.2 GB. The rest of the peak is garbage the collector has not taken
  yet: JavaScriptCore lets the heap grow by the machine's memory.
- With `BUN_JSC_forceRAMSize` in the environment the collector runs sooner and the files are
  the same: at 4 GB the peak is 3.9 GB in 9.7 s; at 2 GB, 3.3 GB in 11.7 s; at 1 GB, 2.6 GB in
  12.3 s (against 4.4 GB in 9.4 s, before the cursor pass was made faster). `bun --smol` does
  not lower the peak.

