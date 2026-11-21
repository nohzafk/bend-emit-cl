# The whole image in one emission: how it sits in the code

The design is `docs/emit-shape-rfc.md`. These notes say where each part of it is in the code
and what was decided while writing it. `bend-emit-cl --image <manifest> <outdir>` is the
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

`emitCl` roots every public function of every module, and for Base every def that runs and
that the runtime does not have. One traversal orders the defs, callees first; it is seeded with
Base's defs and then each module's, in the manifest's order, and it notes for each def the root
whose traversal met it first (`metFrom`). The defs are then put together by module, each
module's in the traversal's order. An import is of an earlier module, so a def's callees are in
its own module or in an earlier one, and the file of a module needs nothing of a later file.

## Names

Nothing is another unit's while an image is analysed: `isExtern` answers no, so every pass
sees every body. A name gets its package only where it is written. `C.IMAGE`
(`codegen/naming.ts`, `Image`) holds the modules, each def's module and name there, and the
module being written, `at`.

- `name_id("$", key)` stays what it is: one flat name for each def of the book, different for
  every def. The tables keyed by a Lisp name (`INLINE_FNS`, `PAIR_TWIN_KINDS`, `C.FL.ids`, the
  origins, the report) go on using it.
- `fnSym(key)` is the symbol written for a def: its name in its module (`$step`: `$` and the
  key's name without the module, a number after it when the module has that name already), with
  `<package>::` in front from another module. A twin's name is its def's with the suffix its
  flat name has (`imageTwin`). Outside an image `fnSym` is what the printer had:
  `externFn(k)?.sym ?? name_id("$", k)`. The printer (`codegen/print.ts`, `print-def.ts`) and
  the form (`codegen/form.ts`) call it.
- `ctorName` and `typeName` take a constructor's or a type's symbol from its module's table
  (`imageTab`, made as `symtab` makes the one table of a module emitted alone: the module's own
  names after the runtime's), and leave the package off in the owning module. So two modules
  that each have a record `Out` both have the plain symbol `out`, as today.
- A def is lowered and printed with `at` set to its module: the lowering keeps text of what it
  binds. While the passes run `at` is null and every name is written with its package; the
  two places that test a symbol's text for `$` or `make-` take the package off first
  (`symBare`, in `opt/frames.ts` and `lower/emit.ts`). `inlineCallsIn` (`lower/arena.ts`) reads
  the calls of a printed body back to their flat names with `imageFlat`.

`bench/score-names.ts <gen> --against <gen>` compares every name hand-written Lisp can refer
to. For host-app's 81 modules the image's 64,155 rows are those of the emission by module.

## The file of a module

`writeUnit`, inside `emitCl`, writes one file: the package and its exports, the structures,
the tables of literal matches, the defs, the public entries, and the origin map. A program has
one unit. An image has one for Base and one for each module, with `at` set to it:

- **structures**: every data type of the module, used or not; Base's file has those of Base
  that are structures of their own.
- **defs**: the module's, in the traversal's order.
- **tables**: those its defs read. A table's name is made of its contents, so two modules that
  read equal tables each define it in their own package.
- **public entries**: of the module's own public functions, named by the def's name without
  the module.

`C.REUSED` holds the constructors whose cells are written, not their symbols: a symbol is one
module's.

## What an image leaves beside its files

- **`runtime.lisp`**: the runtime in the manifest's package, as `--runtime` writes it.
- **`NAMES.json`**: the runtime's package and file; then Base and each module in load order,
  with its file, package, source, and the symbols of its public functions, constructors and
  data types. The emitter does not read it back. `test/conformance.ts --modules <dir>` does:
  it finds the module by its source, loads the files up to the module's own, and
  `namesLoad` makes `ctorName` and `typeName` answer for the module described alone as they
  do in the image.

## Budgets and switches that were one unit's

- **`HUGE_UNIT_DEFS`.** A unit with more defs than this keeps a def called once out of line.
  In an image the count is of the def's own module (`decide` takes a test of a def), so the
  one module of generated tables is treated as it is alone, and the others as they are.
- **Cell reuse and `@unsafe`.** The pass is off for a unit that has an `@unsafe` def. Base has
  some, and an image has every def of Base. In an image the defs that count are those a
  module's defs can reach (`reached`, in `emitCl`): Base's own `Array.fork`, which no module
  calls, does not turn the pass off; a module that calls it turns it off for the whole image.
  This is stricter than the emission by module, which does not see another module's
  `@unsafe` def. As there, an `@unsafe` def the emitter has as a Lisp template of its own
  (`Array.get_unchecked`) does not count: the template uses its array once.

## What changed for the emission by module

A constructor of another module is now cheap and total as one of the module's own is: the test
took `bend.base::make-some` for a call of something unknown. Eight files of host-app's
image change (an argument computed where a thunk was made, and a parameter that gets its type).

## Not done

- `Def.module` and `Unit.modules` are filled from `C.IMAGE`, and the validator checks one against
  the other; the printer reads `C.IMAGE.owner`, not the def.
- `--arena` and `--exports` with `--image` are refused.
- `test/conformance.ts` does not run a core out of an image.
- host-app still builds its image by module (`harness/gen/emit-all.ts`).
