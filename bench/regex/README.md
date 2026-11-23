# regex

A differential test of bend-kit's `regex` package against Go's `regexp`, whose semantics (RE2) the
package states as its own. A Go program draws random patterns and texts from a seed and writes Go's
answers; the same cases go through the Bend `regex`, and every answer must agree.

```sh
bench/regex/run.sh                  # seed 1, 43 000 cases, both lanes
bench/regex/run.sh --no-cl 7        # seed 7, native lane only
bench/regex/run.sh --short 2000 --medium 2000 --long 300
```

It prints the case count and the mismatch count of each lane, and the first three mismatches with
their pattern, text (cut at 300 chars), Go's answers and Bend's. It exits 1 on any mismatch, 2 when a
build fails or an input is missing. A full run takes about 2 minutes on an Apple M-series Mac: 90 s
for the native lane, 15 s for the Common Lisp lane.

## What it checks

Four answers per case, each a line of `want.tsv` and of the lane's `got-*.tsv`: `find` on a `String`
(spans in code points), `find.bytes` on the UTF-8 `Bytes` (spans in bytes), `is_match` on a `String`
and `is_match.bytes`. A find answer is `N` for no match, `E` for a pattern that does not compile, or
`start:end,` per group with `-,` for a group that took no part.

Patterns mix literals, classes and negated classes, `\w \d \s` and their negations, `\p{Lu}`,
`\pL` and their negations, `.`, `\b \B ^ $ \A \z`, `* + ? {1,2}`, alternation, capturing and
non-capturing groups, and a leading `(?i)` four times in five. Texts draw on the letters case folding
treats specially, k K U+212A, s S U+017F, σ ς Σ, ß ẞ, İ ı, Ǆ ǅ ǆ, and patterns on all but ς, Ǆ and ǆ. Three kinds of case, each drawn
from its own generator:

| kind | default count | text |
|---|---|---|
| short | 20 000 | 0–8 chars |
| medium | 20 000 | 0–399 chars, half of them mostly filler that cannot match |
| long | 3 000 | 3 000–70 000 chars, mostly filler, so the skip and DFA paths run; a fifth have `[ab]*a[ab]{k}…`, whose DFA needs 2^k states |

## Lanes

- **native** (always): `bend main.bend -o out/drv`, a native build that reads the cases on stdin and
  prints the answers of `rx.bend`.
- **cl** (by default; `--no-cl` leaves it out): `rx.bend` emitted to Common Lisp by bend-emit-cl,
  compiled by SBCL, and driven by `drive.lisp`.

## Speed: bench.sh

`bench.sh` times bend-kit's `regex` in four lanes on the same inputs and prints, per row, the best of
N runs in ms and whether each lane's answer agrees with the native lane's.

```sh
bench/regex/bench.sh                          # seed 1, 5 runs per row, 3 per case set
bench/regex/bench.sh --reps 3 --case-reps 1 --short 2000 --medium 500 7
```

The inputs are generated from the seed by `gen/benchtext`: 1 000 000 code points of JSON-like log
lines (keys, quoted strings, numbers, ids, uppercase and digit runs, non-ASCII words, and near misses of
the rows' literals; one `\p{Lu}{4}\d{4}` hit two thirds in), 1 MiB of `x`, 100 000 `a`, and 26 `a`
then `!`. The case sets are `gen`'s short and medium cases for the same seed.

Rows: twelve pattern and input pairs (the list is in `bench.sh`), each as `find` on a String
(`scan`), `find.bytes` (`scanb`) and `is_match` on a String (`hit`); then each case set twice: `str`
is `find` and `is_match` on a String per case, `all` adds the two `Bytes` calls.

| lane | what runs |
|---|---|
| native | `bench.bend` built with `bend -o` |
| js | `bench.bend` built with `bend -o bench.js`, run by bun |
| cl | `rx.bend` emitted by bend-emit-cl, compiled by SBCL, timed by `bench.lisp` |
| ppcre | cl-ppcre at a2ea581 under SBCL, timed by `bench.lisp` |

What the timer covers: from just before the first call to just after the last, inside the program,
with the text (or the case list) already read and, for `Bytes` calls, already turned into one char per
UTF-8 byte. Each call compiles its pattern, in every lane, and a `Bytes` call includes
`Bytes.from_string`. The Bend lanes read `IO.now`, in whole ms; the Lisp lanes
`get-internal-real-time`, in µs. Process start, input generation and builds are not timed.

Agreement: a row's answers (spans, `T`/`F`, or for a case set the total length of the answers) must
equal native's; a difference is printed in the `answers` column. cl-ppcre is loaded without
cl-unicode, so its `\p{..}` answers differ; those rows say so and do not count as disagreements.
cl-ppcre has no `Bytes` calls, and runs only the short cases: on some medium ones it backtracks for
longer than the whole run should take; its case answers are not compared. A lane that fails on a row
prints `fail`.

It needs what both lanes of `run.sh` need and uses the same overrides below. For the cl-ppcre lane,
run `qlot install` once in `bench/`. The revision pinned in `bench/qlfile` is installed under the
ignored `bench/.qlot`; `bench.sh` does not clone cl-ppcre.

| | default | override |
|---|---|---|
| cl-ppcre | `bench/.qlot`, at git revision `a2ea581` | `CL_LIBS=<a .qlot directory>` |

The script looks for cl-ppcre under `<CL_LIBS>/dists/*/software/*/`. Without it the lane is skipped
with a message. Everything it writes is in `bench-out/`, which git ignores; `bench-out/results.tsv`
holds the table's rows with each lane's answers.

## Inputs and requirements

| | default | override |
|---|---|---|
| regex package | `bend-kit-regex@0.9.0.0` from BendHub, as imported by `rx.bend` | `REGEX_SRC=<directory holding regex.bend and fold.bend>` |
| bend | `$BEND_TOOLCHAINS/bend-<v>/bin/bend` for the version in this repository's `BEND_VERSION`, else `bend` on `PATH`; 2.0.40 or later (the driver reads stdin with `File.read_line`) | `BEND=<binary>` |
| emitter (cl lane) | the bend-emit-cl checkout containing `bench/` | `BEND_EMIT_CL=<checkout>` |

The native lane needs bend and Go 1.27 or later (its Unicode tables are 17.0, as `fold.bend`'s are);
Bend fetches any missing BendHub packages, including `bend-kit-bytes` and `bend-kit-unicode`. The
cl lane also needs bun and SBCL. To use another released regex version, change the import in
`rx.bend`. With `REGEX_SRC`, the script copies `regex.bend` and `fold.bend` into the build
directory (`out/src` for `run.sh`, `bench-out/src` for `bench.sh`) and rewrites the import there.
Everything `run.sh` writes is in `out/`, which git ignores.

| File | What it is |
|---|---|
| `run.sh` | generate, build, run each lane, compare |
| `gen/` | the Go generator and oracle |
| `rx.bend` | the four answers per case, the core both lanes build |
| `main.bend` | the native lane's driver: stdin to stdout |
| `drive.lisp` | the cl lane's driver |
| `bench.sh`, `bench.bend`, `bench.lisp`, `gen/benchtext/` | the speed comparison: its script, the Bend lanes' driver, the Lisp lanes' driver, its text generator |

## Cores

Every lane is meant to be timed on one core. Bend's native programs run a parallel call (`a b = f(x) g(y)`) on several cores, and the emitted Lisp runs every call in order on one, so a package that uses parallel calls would not be compared like for like. `bench.sh` therefore records each lane process's wall and CPU seconds (`../cores.sh`, kept in `bench-out/cores.tsv`) and ends its output with a line per lane: a process with more CPU seconds than wall seconds used more than one core, and the line says so. A run on 2026-11-23:

```text
cores: CPU seconds / wall seconds of each lane's processes
  native     40 processes, wall    18.60 s, CPU    18.31 s, at most 1.00: one core
  js         40 processes, wall    38.85 s, CPU    52.59 s, at most 1.71: MORE THAN ONE CORE in 20 of them
  cl          1 processes, wall     6.32 s, CPU     6.38 s, at most 1.01: one core
  ppcre       1 processes, wall    21.50 s, CPU    21.49 s, at most 1.00: one core
```

The `js` lane is over one core: bun compiles and collects on helper threads while the program runs, so its times are not those of one core. The other three lanes are.
