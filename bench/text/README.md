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

The default Bend binary is `$BEND_TOOLCHAINS/bend-<v>/bin/bend` for the
version in this repository's `BEND_VERSION`, else `bend` on `PATH`. Set
`BEND=<binary>` to override it. The emitter defaults to the bend-emit-cl checkout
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

Apple M3 Max, Bend 2.0.40, SBCL 2.6.10, the emitter of this commit, and the package versions
above. Both modes use 15 calls per op and agree on the answers for every op.

### Heap

| package | op | native | cl | x | mean | MB | GC | answer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| csv | `parse` | 5.288 | 8.908 | 1.7 | 9.190 | 21.7 | 0.000 | 2571236663 |
| csv | `encode` | 9.981 | 14.251 | 1.4 | 17.570 | 31.2 | 2.389 | 2571236663 |
| csv | `parse.parts` | 4.854 | 8.599 | 1.8 | 9.135 | 21.9 | 0.200 | 1786898835 |
| csv | `encode.parts` | 9.876 | 13.772 | 1.4 | 15.000 | 30.7 | 0.643 | 1786898835 |
| json | `parse.bytes` | 3.241 | 10.745 | 3.3 | 11.809 | 35.6 | 0.581 | 4114665117 |
| json | `unique.keys` | 2.302 | 3.859 | 1.7 | 4.438 | 25.6 | 0.000 | 4114665117 |
| json | `encode.bytes` | 2.770 | 6.462 | 2.3 | 7.351 | 6.3 | 0.600 | 4114665117 |
| json | `parse.parts` | 5.376 | 10.288 | 1.9 | 12.165 | 35.6 | 1.452 | 970527676 |
| json | `encode.parts` | 3.752 | 6.273 | 1.7 | 6.718 | 6.1 | 0.000 | 970527676 |
| markdown | `to_html` | 13.561 | 5.144 | 0.4 | 5.853 | 30.4 | 0.121 | 1940336995 |
| markdown | `to_html.parts` | 12.780 | 5.137 | 0.4 | 5.836 | 30.5 | 0.072 | 3397713550 |

### Arena (`--arena`)

| package | op | native | cl | x | mean | MB | GC | arena MB | answer |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| csv | `parse` | 4.917 | 19.992 | 4.1 | 22.272 | 36.2 | 0.690 | 21.8 | 2571236663 |
| csv | `encode` | 9.934 | 14.929 | 1.5 | 15.201 | 2.1 | 0.000 | 31.1 | 2571236663 |
| csv | `parse.parts` | 4.839 | 19.378 | 4.0 | 20.171 | 36.4 | 0.184 | 23.0 | 1786898835 |
| csv | `encode.parts` | 9.837 | 14.631 | 1.5 | 14.881 | 2.1 | 0.000 | 32.9 | 1786898835 |
| json | `parse.bytes` | 3.242 | 23.442 | 7.2 | 25.896 | 36.1 | 1.333 | 40.2 | 4114665117 |
| json | `unique.keys` | 2.296 | 11.756 | 5.1 | 14.139 | 17.4 | 1.847 | 25.6 | 4114665117 |
| json | `encode.bytes` | 2.750 | 8.515 | 3.1 | 8.939 | 2.1 | 0.000 | 39.4 | 4114665117 |
| json | `parse.parts` | 5.430 | 22.977 | 4.2 | 24.291 | 39.0 | 0.767 | 98.6 | 970527676 |
| json | `encode.parts` | 3.715 | 9.113 | 2.5 | 9.535 | 5.8 | 0.000 | 66.3 | 970527676 |
| markdown | `to_html` | 13.244 | 5.273 | 0.4 | 5.308 | 0.0 | 0.000 | 30.4 | 1940336995 |
| markdown | `to_html.parts` | 12.635 | 5.431 | 0.4 | 5.452 | 0.4 | 0.000 | 31.0 | 3397713550 |

## Allocation census

`bench/text/census.sh [--tuples] [--rows N] PACKAGE OP` reports allocations by
type for one call in the CL lane. It emits the core in heap mode, prepares input
outside the arena, and runs the op inside an arena where nothing is collected.
It then counts the objects left in that arena. `--tuples` distinguishes pairs by
the types of their components; `--rows` sets the number of types to list (default
25).

- JSON `parse.bytes`: 35.73 MB and 1,062,094 objects, including 234,057 `CONS`
  (10.5% of bytes) and the parser's state records, one made a step: 64,003
  `BAFTER` (8.6%), 64,002 `BSEP` (8.6%), 60,001 `BNUM` (8.1%), 56,002 `BSTR`
  (7.5%), 64,003 `BVALUE` (5.7%) and 40,002 `BCOLON` (5.4%).
- CSV `parse`: 21.77 MB and 785,714 objects, including 341,710 `CONS` (25.1% of
  bytes), 160,000 `BYTES` (23.5%) and 100,000 `SPAN` (22.0%).
- CSV `encode`: 31.10 MB and 1,400,456 objects, including 988,454 `CONS` (50.9%
  of bytes) and 268,001 `BYTES` (27.6%).
