# text

The speed of bend-kit's text packages in two lanes on the same input: built natively
by Bend and emitted to Common Lisp by bend-emit-cl. The packages are `json`, `csv`
and `markdown`.

```sh
bench/text/bench.sh             # every package, 7 calls per op
bench/text/bench.sh --reps 15
bench/text/bench.sh csv         # one package
```

It prints the fastest call of each lane in ms, the CL lane as a multiple of native,
the CL heap allocated during its fastest call in decimal MB, and the answer. It
compares the answers of every call, not only the fastest ones. It exits 0 when the
answers agree, 1 on a difference, and 2 when an input, build, or lane run fails.
A lane that does not supply an op is shown as `-` for that op.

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
containing `bench/`; `BEND_EMIT_CL=<checkout>` overrides it. The tool also needs
Bun, SBCL, and Python 3. Build and run output stays under the ignored `bench-out/`
directory.

## Ops and input

The ops and the input of each package are those of the package's own bench in
bend-kit (`<package>/bench`). `<package>/input.py` generates the input for both
lanes.

| Package | Input | Ops |
|---|---|---|
| `json` | 4,000 records in a pretty-printed ASCII document, 1,361,421 bytes | `parse.bytes`, `unique.keys`, `encode.bytes` |
| `csv` | 20,000 rows of five fields, CRLF line ends, quotes only where needed, 664,194 bytes; the third field cycles through plain text, a comma, doubled quotes, an embedded CRLF and an empty field | `parse`, `encode` |
| `markdown` | 100 copies of one section, numbered 0 to 99, 35,550 bytes: a heading, inline markup, a link with a title, entities, inline HTML, nested bullet and ordered lists, a block quote, fenced code and a thematic break | `to_html` |

The answer of an op depends on every byte of its result:

- **json**: the package bench's wrapping 32-bit `h = h*31 + byte` over the compact
  output, plus its byte length. For parse, the check encodes the parsed value. For
  unique keys, it checks the Boolean and encodes the returned value. A parse failure
  or a duplicate key is reported as such, not as a checksum.
- **csv**: the same `h = h*31 + byte` plus the length, over the encoded bytes. For
  parse, the check encodes the parsed rows; a parse failure is reported with its
  position.
- **markdown**: FNV-1a over every byte of the HTML. The package's own bench states
  the same checksum for this document, `1940336995`.

## Lanes

| Lane | What runs |
|---|---|
| native | `<package>/bench.bend` built with `bend -o` calls `<package>/core.bend`. |
| cl | `<package>/core.bend` emitted as a whole program and compiled by SBCL; `bench.lisp` times the calls made by `<package>/bench.lisp`. |

Both lanes time one call of the same pure Bend operation:

| Op | Signature |
|---|---|
| json `parse.bytes` | `Bytes -> Maybe<Val>` |
| json `unique.keys` | `Val -> Val & Bool` |
| json `encode.bytes` | `Val -> Bytes` |
| csv `parse` | `Bytes -> Result<U32, List<List<Bytes>>>` |
| csv `encode` | `List<List<Bytes>> -> Bytes` |
| markdown `to_html` | `String -> String` |

The Lisp adapters pass the emitted structs, lists and tuples unchanged. A `String`
crosses as a Lisp string: for `to_html` the CL timer includes taking the Lisp
string in and handing a flat Lisp string back. Both lanes read the file before any
timer starts. Each call gets freshly prepared input: packed bytes for a parse, a
parsed value for `unique.keys` or an encode. Neither preparation nor the answer
checks are timed. Native uses bend-kit's `Time.mono.us`; CL uses
`get-internal-real-time` and measures allocation with `sb-ext:get-bytes-consed`.

A package adds a directory with `ops.txt` (one op per line), `input.py` (writes to
the path it receives), `core.bend`, `bench.bend`, and `bench.lisp`. The runner
builds it separately against the same-named bend-kit package. Both `core.bend`
and `bench.bend` must import `bend-kit-<name>@<version>/<name>.bend` so the
runner can rewrite those imports for the `KIT` override. Its drivers take
over input preparation and answer checking, and use the same per-call TSV format
for the shared reporter.

## Results

2026-11-22, Apple M3 Max, macOS 27.2.1; Bend 2.0.40, bend-emit-cl `04cde2c`,
SBCL 2.6.10; the package versions above. Fastest of 15 calls per lane, in ms.

| Package | Op | Native ms | CL ms | CL/native | CL heap MB | Answer |
|---|---|---:|---:|---:|---:|---:|
| csv | parse | 4.907 | 9.128 | 1.9× | 23.0 | 2571236663 |
| csv | encode | 9.899 | 15.040 | 1.5× | 31.1 | 2571236663 |
| json | parse.bytes | 3.157 | 17.143 | 5.4× | 108.9 | 4114665117 |
| json | unique.keys | 2.331 | 5.220 | 2.2× | 25.7 | 4114665117 |
| json | encode.bytes | 2.740 | 7.007 | 2.6× | 6.2 | 4114665117 |
| markdown | to_html | 12.919 | 5.029 | 0.4× | 30.8 | 1940336995 |

The answers agree for all six ops. The CL times are 1.5× to 5.4× the native times
on `json` and `csv`, and 0.4× on `markdown`.
