# text

The speed of bend-kit's text packages in two lanes on the same input: built natively
by Bend and emitted to Common Lisp by bend-emit-cl. The first package is `json`.

```sh
bench/text/bench.sh             # 7 calls per op
bench/text/bench.sh --reps 15
```

It prints the fastest call of each lane in ms, the CL lane as a multiple of native,
the CL heap allocated during its fastest call in decimal MB, and the answer. It
compares the answers of every call, not only the fastest ones. It exits 0 when the
answers agree, 1 on a difference, and 2 when an input, build, or lane run fails.
A lane that does not supply an op is shown as `-` for that op.

The runner measures the BendHub package at the version its `core.bend` imports:
`bend-kit-json@0.7.2.1` in `json/core.bend`. Bend fetches any missing packages,
including `bend-kit-time@0.3.0.0` for the native lane's clock. To measure another
released version, change the package import in both `core.bend` and `bench.bend`.
`KIT=<bend-kit checkout>` instead copies the checkout's package file into the
build directory and rewrites both imports there.

The default Bend binary is `$BEND_TOOLCHAINS/bend-<v>/bin/bend` for the
version in this repository's `BEND_VERSION`, else `bend` on `PATH`. Set
`BEND=<binary>` to override it. The emitter defaults to the bend-emit-cl checkout
containing `bench/`; `BEND_EMIT_CL=<checkout>` overrides it. The tool also needs
Bun, SBCL, and Python 3. Build and run output stays under the ignored `bench-out/`
directory.

## Ops and input

`parse.bytes`, `unique.keys`, and `encode.bytes` use the document from bend-kit's
`json/bench`: 4,000 records in a pretty-printed ASCII JSON document (1,361,421
bytes). `json/input.py` generates it for both lanes. The answer uses the package
bench's wrapping 32-bit `h = h*31 + byte` over the compact output, plus its byte
length. For parse, the check encodes the parsed value. For unique keys, it checks
the Boolean and encodes the returned value. Both checks detect changes that alter
the resulting compact text; a parse failure or duplicate key is not a checksum.

## Lanes

| Lane | What runs |
|---|---|
| native | `json/bench.bend` built with `bend -o` calls `json/core.bend`. |
| cl | `json/core.bend` emitted as a whole program and compiled by SBCL; `bench.lisp` times the calls made by `json/bench.lisp`. |

Both lanes time one call of the same pure Bend operation: `Bytes -> Maybe<Val>`
for parse, `Val -> Val & Bool` for unique keys, and `Val -> Bytes` for encode. The
Lisp adapter passes the emitted ADT structs unchanged, including the `Bytes`
wrapper and the `Val`, and uses the emitted tuple for the unique-keys result. Both
lanes read the file before any timer starts. Each call gets freshly prepared
input: packed bytes for parse, a parsed value for unique keys or encode. Neither
preparation nor the checksums are timed. Native uses bend-kit's `Time.mono.us`;
CL uses `get-internal-real-time` and measures allocation with
`sb-ext:get-bytes-consed`.

A package adds a directory with `ops.txt` (one op per line), `input.py` (writes to
the path it receives), `core.bend`, `bench.bend`, and `bench.lisp`. The runner
builds it separately against the same-named bend-kit package. Both `core.bend`
and `bench.bend` must import `bend-kit-<name>@<version>/<name>.bend` so the
runner can rewrite those imports for the `KIT` override. Its drivers take
over input preparation and answer checking, and use the same per-call TSV format
for the shared reporter.

## Results

2026-11-22, Apple M3 Max, macOS 27.2.1; bend-kit `json` 0.7.2.1, Bend 2.0.40,
bend-emit-cl `d135b09`, SBCL 2.6.10. Fastest of seven calls per lane, in ms.

| Op | Native ms | CL ms | CL/native | CL heap MB | Answer |
|---|---:|---:|---:|---:|---:|
| parse.bytes | 3.048 | 16.591 | 5.4× | 108.8 | 4114665117 |
| unique.keys | 2.198 | 4.991 | 2.3× | 25.7 | 4114665117 |
| encode.bytes | 2.593 | 7.353 | 2.8× | 6.2 | 4114665117 |

The answers agree for all three ops; the CL times are 2.3× to 5.4× the native times.
