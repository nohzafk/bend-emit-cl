# Bench

## In this directory

| Files | What they do |
|---|---|
| `run.sh` and `cores/` | Emitted Lisp alone on JSON, Markdown and CSV, for comparing emitter checkouts and modes (below). |
| [`hash/`](hash/README.md) | bend-kit's `hash`: native Bend, emitted Lisp and Ironclad. |
| [`regex/`](regex/README.md) | bend-kit's `regex`: a differential test against Go's `regexp`, and speed of emitted Lisp against native Bend, Bend's JS build and cl-ppcre. |
| [`text/`](text/README.md) | bend-kit's text packages (JSON, CSV and Markdown): native Bend and emitted Lisp. |
| `qlfile`, `qlfile.lock`, `bench-refs.asd` | Reference libraries for the hash and regex benchmarks; run `qlot install` once in `bench/` to populate the ignored `bench/.qlot`. |
| `hub-sweep.py` | See [BendHub's pure packages](#bendhubs-pure-packages). |
| `score-static.ts`, `score-passes.ts`, `score-defs.ts`, `score-names.ts`, `score-diff.ts`, `score-notes.sh`, `gen-same.ts`, `census.sh` | Counts and comparisons of emitted output; each says what it does at its head. |

Speed and allocation of emitted code on three BendHub packages, for judging
the emitter's passes (see [`docs/techniques.md`](../docs/techniques.md)) by
what they do to real cores.

## Cores and workloads

Each core in `cores/` imports one BendHub package at a pinned version and
exports one function, which the workloads call on strings:

| core | package | function |
|---|---|---|
| `json` | `bend-kit-json@0.7.2.0`, `bend-kit-bytes@0.3.3.0` | `roundtrip`: parse JSON, encode it again |
| `md` | `bend-kit-markdown@0.1.0.0` | `html`: markdown to HTML |
| `csv` | `bend-kit-csv@0.3.0.0`, `bend-kit-bytes@0.3.3.0` | `roundtrip`: parse CSV, encode it again |

Each core has two workloads: one large input in one call, and many small
inputs, one call each.

| workload | calls | input |
|---|---|---|
| `json-doc` | 1 | the 224 records of `json-lines` as one array, 968 KB |
| `json-lines` | 224 | one record per call, 300 B to 50 KB, 968 KB in all |
| `md-doc` | 1 | one document, 300,000 characters |
| `md-chunks` | 74 | `md-doc` cut into pieces of 4,000 characters |
| `csv-table` | 1 | 12,000 rows of 8 fields, 1.4 MB |
| `csv-rows` | 400 | 30 rows each, each from its own seed |

`corpus.lisp` generates every input from a fixed seed, so the inputs are the
same on every run and machine. A JSON record is shaped like a line of a
message log: nested objects and arrays, prose with newlines, tabs, quotes,
backslashes and characters outside ASCII (some written as `\u` escapes,
surrogate pairs included), and integers, decimals and exponents. The
markdown has headings, paragraphs, emphasis, code spans, links, bulleted,
numbered and nested lists, fenced code blocks and block quotes. A CSV field
is a number, a word, or a quoted field with a comma and doubled quotes. Both
string-heavy passes of the emitter (ropes, slices, buffers) and its record
passes show up here.

## Running

Needs bun, SBCL, and the emitter checkout's `vendor/bend`. The emitter reads
the packages from the BendHub cache (`BEND_LIB`, default `~/.bend/lib`) and
fetches a missing one from the hub.

```sh
bench/run.sh                         # all cores, the emitter this bench is in, 7 runs
bench/run.sh json md                 # some cores
bench/run.sh --runs 15 --mode arena  # cores emitted with --arena
bench/run.sh --emitter ../other      # another emitter checkout
```

`run.sh` emits each core with the emitter checkout's `src/emit-cl.ts` into a
temporary directory, compiles it with SBCL (default heap), and runs
`bench.lisp` in a fresh SBCL per core. Each workload runs once to warm up,
then the heap is collected and it runs `--runs` times; a run is every call of
the workload.

| column | meaning |
|---|---|
| `calls` | calls per run |
| `in KB` | characters of input per run, in thousands |
| `best ms`, `mean ms` | wall time of the fastest run and the mean of all runs |
| `MB/call` | bytes allocated on the heap per call, mean over the runs (`sb-ext:get-bytes-consed`) |
| `arena MB` | `--mode arena` only: bytes allocated in the call's arena per call, read when the arena is emptied; the heap column then holds what stays outside, mostly the result copied out |
| `GC ms` | garbage collection time per run |
| `output hash` | FNV-1a of every output of the last run |

`--mode arena` emits the cores with `--arena`: each call runs in an arena of
the emitted runtime. The emitter skips record reuse in arena mode so a heap
record cannot come to point into an arena. An arena call allocates more
bytes than a heap call; it collects none of them.

## Comparing two emitter checkouts

```sh
bench/run.sh --vs ../bend-emit-cl-main         # A: this checkout, B: the other
bench/run.sh --emitter A-dir --vs B-dir json
```

Both checkouts emit the same cores from this `bench/`, and each side runs
every core before the other side starts. The table puts A and B side by side;
`B/A` is B's best time over A's. The last column says `same` when both
outputs hash alike and `DIFFERS` with both hashes when they do not; then
`run.sh` names those workloads and exits 1. A checkout compared with itself
has shown `B/A` from 0.95 to 1.01; a difference of that size, or smaller than
the gap between best and mean, is noise. Other load on the machine shows up
as a mean far above the best.

## Allocation census

```sh
bench/census.sh json          # a core's name: its first workload, json-doc
bench/census.sh md-chunks     # a workload
bench/census.sh --tuples json # tell pairs apart by the types of their components
bench/census.sh --rows 40 --emitter ../other csv-rows
```

`census.sh` emits the core on the heap (no `--arena`), runs every call of the
workload once to warm up, then once more inside one arena that is never
emptied, and walks the arena: every object left in it is one the workload
allocated. The table gives, per type, the count of objects, their bytes, and
their share of the bytes; a closure is told apart by the function it was made
in, a simple vector by its length. The arena walk reads SBCL's internal block
layout (`sb-vm::map-objects-in-range`) and is tested with SBCL 2.6.10.

## BendHub's pure packages

`bench/hub-sweep.py <work-dir>` emits every pure package of the hub and compiles
the output in SBCL. It needs the network the first time: what it fetches stays in
`<work-dir>` (about 60 MB), and a unit that has a result is not run again. The
header of the script lists the outcomes; the last run is in
[`docs/techniques.md`](../docs/techniques.md), section 9. It exits 1 when a unit
fails in the emitter or in SBCL.
