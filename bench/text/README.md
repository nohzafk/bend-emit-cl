# text

The speed of bend-kit's JSON, CSV and Markdown packages on the same inputs in two
lanes: native Bend and Common Lisp emitted by bend-emit-cl.

`bench/text/bench.sh [--reps N] [--arena] [PACKAGE...]` runs every package by
default, with 7 calls per op. `--arena` emits the CL lane with the emitter's
`--arena`.

`report.py` prints the column legend. `native` and `cl` give the fastest call
in each lane in ms; `x` is `cl / native`; `mean` is the mean CL call time in
ms; `MB` is the CL heap allocation of the fastest CL call in decimal MB; and
`GC` is mean GC time per CL call in ms. With `--arena`, `arena MB` gives the
mean arena allocation per CL call in decimal MB. The reporter compares answers
from every call, not only the fastest ones. A lane that does not supply an op is
shown as `-`. The runner exits 0 when the answers agree, 1 on a difference, and
2 when an input, build, or lane run fails.

The runner measures the BendHub package at the version its `core.bend` imports:

| Package | Import |
|---|---|
| `json` | `bend-kit-json@0.7.2.1` |
| `csv` | `bend-kit-csv@0.3.0.0` |
| `markdown` | `bend-kit-markdown@0.3.9.0` |

Bend fetches any missing packages, including `bend-kit-time@0.3.0.0` for the native
lane's clock. To measure another released version, change the package import in
both `core.bend` and `bench.bend`. `KIT=<bend-kit checkout>` instead copies the
checkout's package files into the build directory and rewrites both imports there.

`BEND=<binary>` pins the Bend binary. Without it, `BEND_TOOLCHAINS=<dir>` names a
directory of `bend-<v>` builds, and the one for this repository's `BEND_VERSION` is
used; with neither, `bend` on `PATH` runs. The emitter defaults to the bend-emit-cl checkout
containing `bench/`; `BEND_EMIT_CL=<checkout>` measures another checkout, one run at a time. The tool also needs
Bun, SBCL, and Python 3. Build and run output stays under the ignored `bench-out/`
directory.

## Ops and input

Each package lists its ops in `<package>/ops.txt`. The single-input fixtures
come from the packages' own benches in bend-kit (`<package>/bench`).
`<package>/input.py` generates the large file `input` and the small inputs in
`input.parts` for both lanes. The small inputs are separated by byte `0x1E`.
A `.parts` op makes one library call per small input inside one timed call.

| Package | Large input | Small inputs |
|---|---|---|
| `json` | 4,000 records in a pretty-printed ASCII document, 1,361,421 bytes | 4,000 individual records, 1,037,384 bytes |
| `csv` | 20,000 rows of five fields, CRLF line ends, quotes only where needed, 664,194 bytes; the third field cycles through plain text, a comma, doubled quotes, an embedded CRLF and an empty field | 400 documents of 50 rows, 664,593 bytes |
| `markdown` | 100 copies of one section, numbered 0 to 99, 35,550 bytes: a heading, inline markup, a link with a title, entities, inline HTML, nested bullet and ordered lists, a block quote, fenced code and a thematic break | 100 individual sections, 35,649 bytes |

The answer of an op depends on every byte of its result:

- **json**: the package bench's wrapping 32-bit `h = h*31 + byte` over the compact
  output, plus its byte length. For parse, the check encodes the parsed value. For
  unique keys, it checks the Boolean and encodes the returned value. A parse failure
  or a duplicate key is reported as such, not as a checksum.
- **csv**: the same `h = h*31 + byte` plus the length, over the encoded bytes. For
  parse, the check encodes the parsed rows; a parse failure is reported with its
  position.
- **markdown**: FNV-1a over every byte of the HTML. The package's own bench states
  the same checksum for the large document, `1940336995`.

For `.parts` ops, the check sums the individual answers with 32-bit wraparound
or reports the first nonnumeric answer.

## Lanes

| Lane | What runs |
|---|---|
| native | One program per op. `bench.sh` writes a `main.bend` that calls `B.start(~B.op.<op>)` and compiles it with `bend -o`. `<package>/bench.bend` defines `start` and one `op.<name>` per op, but no `main`. |
| cl | `<package>/core.bend` is emitted as a whole program and compiled by SBCL. Each op runs in its own SBCL process: `bench.lisp` makes one untimed call through `<package>/bench.lisp`, runs a full GC, then times the remaining calls. |

With all five JSON ops in one native program, the fastest calls of `parse.bytes`,
`unique.keys` and `encode.bytes` took 5.3, 4.3 and 3.5 ms, respectively. In separate
programs they took 3.0, 2.2 and 2.7 ms. Adding one more reachable case to the program
was enough to slow the other ops whether or not that case ran. The cause is unknown.
CSV and Markdown showed no such difference.

Both lanes time the same pure operations. In the signatures, `Rows` and `Parsed`
are the CSV types `List<&1, List<&1, Bytes.Bytes>>` and `Result<&1, &1, U32, Rows>`.

| Op | Signature |
|---|---|
| json `parse.bytes` | `Bytes.Bytes -> Maybe<&1, Json.Val>` |
| json `unique.keys` | `Json.Val -> Json.Val & Bool` |
| json `encode.bytes` | `Json.Val -> Bytes.Bytes` |
| json `parse.parts` | `List<Bytes.Bytes> -> List<Maybe<&1, Json.Val>>` |
| json `encode.parts` | `List<Json.Val> -> List<Bytes.Bytes>` |
| csv `parse` | `Bytes.Bytes -> Parsed` |
| csv `encode` | `Rows -> Bytes.Bytes` |
| csv `parse.parts` | `List<Bytes.Bytes> -> List<Parsed>` |
| csv `encode.parts` | `List<Rows> -> List<Bytes.Bytes>` |
| markdown `to_html` | `String -> String` |
| markdown `to_html.parts` | `List<&2, String> -> List<&2, String>` |

The Lisp adapters pass the emitted structs, lists and tuples unchanged. A `String`
crosses as a Lisp string: the CL timer for Markdown includes passing Lisp strings
in and getting flat Lisp strings back. Both lanes read the files before any timer
starts. Each call gets freshly prepared input, such as packed bytes for a parse
or parsed values for `unique.keys` and the encodes. Neither preparation nor the
answer checks are timed. Native uses bend-kit's `Time.mono.us`; CL uses
`get-internal-real-time` and measures allocation with `sb-ext:get-bytes-consed`.

A package adds a directory with `ops.txt` (one op per line), `input.py` (writes to
the path it receives), `core.bend`, `bench.bend`, and `bench.lisp`. The runner
builds it separately against the same-named bend-kit package. Both `core.bend`
and `bench.bend` must import `bend-kit-<name>@<version>/<name>.bend` so the
runner can rewrite those imports for the `KIT` override. Its drivers take
over input preparation and answer checking, and use the same per-call TSV format
for the shared reporter.

## Results

Apple M3 Max, Bend 2.0.40, SBCL 2.6.10, emitter commit `620dcf5`, and the package versions
above. Both modes use 15 calls per op and agree on the answers for every op.

### Heap

| package | op | native | cl | x | mean | MB | GC | answer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| csv | `parse` | 4.964 | 5.691 | 1.1 | 6.261 | 20.4 | 0.180 | 2571236663 |
| csv | `encode` | 9.860 | 7.696 | 0.8 | 8.315 | 30.9 | 0.000 | 2571236663 |
| csv | `parse.parts` | 4.906 | 5.196 | 1.1 | 5.556 | 20.4 | 0.000 | 1786898835 |
| csv | `encode.parts` | 10.000 | 7.672 | 0.8 | 9.121 | 30.5 | 1.003 | 1786898835 |
| json | `parse.bytes` | 3.246 | 6.663 | 2.1 | 7.811 | 16.8 | 0.367 | 4114665117 |
| json | `unique.keys` | 2.271 | 2.323 | 1.0 | 4.801 | 19.3 | 2.078 | 4114665117 |
| json | `encode.bytes` | 2.755 | 3.301 | 1.2 | 3.465 | 4.1 | 0.000 | 4114665117 |
| json | `parse.parts` | 5.488 | 5.939 | 1.1 | 6.711 | 16.7 | 0.361 | 970527676 |
| json | `encode.parts` | 4.089 | 3.678 | 0.9 | 4.121 | 4.1 | 0.000 | 970527676 |
| markdown | `to_html` | 13.594 | 4.060 | 0.3 | 4.798 | 21.0 | 0.075 | 1940336995 |
| markdown | `to_html.parts` | 13.076 | 4.070 | 0.3 | 4.885 | 21.2 | 0.035 | 3397713550 |

### Arena (`--arena`)

These are fastest calls. Steady-state times with GC, and why a result that is a tree is three to six
times slower here, are in [`docs/memory.md`](../../docs/memory.md).

| package | op | native | cl | x | mean | MB | GC | arena MB | answer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| csv | `parse` | 5.028 | 17.398 | 3.5 | 19.608 | 36.2 | 0.685 | 20.4 | 2571236663 |
| csv | `encode` | 10.107 | 8.501 | 0.8 | 9.018 | 2.2 | 0.000 | 31.0 | 2571236663 |
| csv | `parse.parts` | 4.887 | 16.538 | 3.4 | 17.465 | 36.4 | 0.199 | 23.0 | 1786898835 |
| csv | `encode.parts` | 10.357 | 8.260 | 0.8 | 8.608 | 2.1 | 0.000 | 31.2 | 1786898835 |
| json | `parse.bytes` | 3.279 | 18.962 | 5.8 | 20.864 | 35.9 | 0.894 | 21.2 | 4114665117 |
| json | `unique.keys` | 2.297 | 10.777 | 4.7 | 13.208 | 17.5 | 1.686 | 19.3 | 4114665117 |
| json | `encode.bytes` | 2.776 | 5.177 | 1.9 | 5.527 | 2.2 | 0.000 | 37.4 | 4114665117 |
| json | `parse.parts` | 5.566 | 18.320 | 3.3 | 19.935 | 39.0 | 0.849 | 65.7 | 970527676 |
| json | `encode.parts` | 3.785 | 6.428 | 1.7 | 7.224 | 5.8 | 0.000 | 66.3 | 970527676 |
| markdown | `to_html` | 13.172 | 4.182 | 0.3 | 4.684 | 0.0 | 0.000 | 21.0 | 1940336995 |
| markdown | `to_html.parts` | 13.246 | 4.293 | 0.3 | 4.627 | 0.4 | 0.000 | 21.3 | 3397713550 |

## Allocation census

`bench/text/census.sh [--tuples] [--rows N] PACKAGE OP` reports allocations by
type for one call in the CL lane. It emits the core in heap mode, prepares input
outside the arena, and runs the op inside an arena where nothing is collected.
It then counts the objects left in that arena. `--tuples` distinguishes pairs by
the types of their components; `--rows` sets the number of types to list (default
25).

- JSON `parse.bytes`: 35.49 MB and 1,055,272 objects, including 235,235 `CONS`
  (10.6% of bytes) and the parser's state records, one made a step: 64,003
  `BAFTER` (8.7%), 64,002 `BSEP` (8.7%), 60,001 `BNUM` (8.1%), 56,002 `BSTR`
  (7.6%), 64,003 `BVALUE` (5.8%) and 40,002 `BCOLON` (5.4%).
- CSV `parse`: 21.77 MB and 785,720 objects, including 341,718 `CONS` (25.1% of
  bytes), 160,000 `BYTES` (23.5%) and 100,000 `SPAN` (22.0%).
- CSV `encode`: 31.10 MB and 1,400,456 objects, including 988,454 `CONS` (50.9%
  of bytes) and 268,001 `BYTES` (27.6%).

## Cores

Every lane is meant to be timed on one core. Bend's native programs run a parallel call (`a b = f(x) g(y)`) on several cores, and the emitted Lisp runs every call in order on one, so a package that uses parallel calls would not be compared like for like. `bench.sh` therefore records each lane process's wall and CPU seconds (`../cores.sh`, kept in `bench-out/cores.tsv`) and ends its output with a line per lane: a process with more CPU seconds than wall seconds used more than one core, and the line says so. A run on 2026-11-23:

```text
cores: CPU seconds / wall seconds of each lane's processes
  native     11 processes, wall     3.35 s, CPU     1.62 s, at most 0.58: one core
  cl         11 processes, wall     2.76 s, CPU     2.69 s, at most 1.00: one core
```
