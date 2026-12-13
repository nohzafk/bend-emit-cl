# hash

The speed of bend-kit's `hash` package in three lanes on the same bytes: built natively by Bend,
emitted to Common Lisp by bend-emit-cl, and Ironclad's own hashes.

```sh
bench/hash/bench.sh             # 7 calls per op
bench/hash/bench.sh --reps 15
```

It prints, per op, the fastest call of each lane in ms, the Lisp lanes as multiples of the native
lane, the heap each Lisp lane allocated per call, and the hash. It exits 1 when a call of any lane
printed another hash than the native lane's, 2 when a build fails or an input is missing. The first
run also compiles Ironclad.

## Ops and input

The ops, the input and the hashes are those of the package's own bench (`hash/bench` in bend-kit).
`crc32`, `adler32`, `fnv1a32`, `fnv1a64`, `xxh32`, `xxh64`, `siphash13` and `siphash24` run on
16,777,213 bytes, byte `i` is `i mod 251`, seeds and SipHash keys 0. `crc32_short` is CRC-32 of the
first 16 bytes 100,000 times: the cost of a call.

## Lanes

| lane | what runs |
|---|---|
| native | `bench.bend` built with `bend -o`: it calls `run` of `hx.bend` |
| cl | `hx.bend` emitted by bend-emit-cl, compiled by SBCL; `bench.lisp` calls its `run` |
| ironclad | Ironclad under SBCL, on a `(simple-array (unsigned-byte 8) (*))`: `digest-sequence` with `:crc32` and `:adler32`, and its SipHash MAC with 1 compression and 3 finalization rounds for `siphash13`, 2 and 4 for `siphash24`. It has no FNV and no xxHash |

Both Bend lanes run the same Bend code up to the call: `run(op, buffer)` of `hx.bend` calls one hash
and returns the buffer and the hash as hex. What the timer covers: that one call, with the buffer
already built. The native lane reads bend-kit's `Time.mono.us`, the Lisp lanes
`get-internal-real-time`, both in µs. An Ironclad call makes its digest or MAC object inside the
timer, as `digest-sequence` does. Process start, the buffer and the builds are not timed.

## Results

Apple M3 Max, macOS 27.2.1, 2026-11-22. `hash` 0.3.2.0, Bend 2.0.40, bend-emit-cl d135b09, SBCL 2.6.10,
Ironclad 0.61. Fastest of 15 calls, ms; `x` is the multiple of the native lane. MB is heap allocated
on the last call of each Lisp lane, rounded to one decimal place.

| op | native | cl | x | cl MB/call | ironclad | x | ironclad MB/call | hash |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| crc32 | 6.41 | 10.11 | 1.6 | 0.0 | 52.95 | 8.3 | 0.0 | `b99c61cb` |
| adler32 | 15.65 | 16.62 | 1.1 | 0.0 | 13.04 | 0.8 | 0.0 | `1a0c3336` |
| fnv1a32 | 17.62 | 20.80 | 1.2 | 0.0 | — | — | — | `d3ed8073` |
| fnv1a64 | 37.34 | 51.41 | 1.4 | 0.0 | — | — | — | `c4b7033804d9b153` |
| xxh32 | 1.90 | 4.24 | 2.2 | 0.0 | — | — | — | `c004c50d` |
| xxh64 | 6.09 | 10.60 | 1.7 | 0.0 | — | — | — | `ba036b508762d94b` |
| siphash13 | 4.42 | 9.12 | 2.1 | 0.0 | 3.06 | 0.7 | 0.0 | `5499ab03ca48bea5` |
| siphash24 | 8.64 | 15.98 | 1.8 | 0.0 | 5.21 | 0.6 | 0.0 | `f0c18ef62990dd94` |
| crc32_short | 0.41 | 1.10 | 2.7 | 3.2 | 15.19 | 36.6 | 9.6 | `cecee288` |

Every lane that ran an op printed the same hash for it.

The emitted Lisp is closest to native on `adler32` (1.1×) and `fnv1a32` (1.2×). Its largest
relative gap is `crc32_short` (2.7×); on the full input, `xxh32` (2.2×) and `siphash13` (2.1×)
are furthest from native. `crc32_short` is the only op with allocation visible at the table's
precision: 3.2 MB in emitted Lisp and 9.6 MB in Ironclad.

The emitted Lisp is faster than Ironclad on both CRC-32 ops and slower on `adler32`,
`siphash13` and `siphash24`. The package represents a 64-bit word as two `U32` halves, so
64-bit hashes in emitted Lisp handle carries and rotations across those halves; Ironclad's
SipHash uses 64-bit arithmetic.

## Inputs and requirements

| | default | override |
|---|---|---|
| hash package | `bend-kit-hash@0.3.2.0` from BendHub, as imported by `hx.bend` | `KIT=<bend-kit checkout>` |
| bend | `$BEND` if set; else `$BEND_TOOLCHAINS/bend-<v>/bin/bend`, `<v>` from this repository's `BEND_VERSION`; else `bend` on `PATH` | `BEND=<binary>` pins one binary; `BEND_TOOLCHAINS=<dir>` names the directory of `bend-<v>` builds |
| emitter | the bend-emit-cl checkout containing `bench/` | `BEND_EMIT_CL=<checkout>` |
| Ironclad and its dependencies | `bench/.qlot`, from the Quicklisp dist pinned by `bench/qlfile.lock` | `CL_LIBS=<a .qlot directory>` |

It needs bend, bun and SBCL. Bend fetches any missing BendHub packages, including
`bend-kit-time@0.3.0.0`, which supplies the native lane's clock. To measure another released hash
version, change the import in `hx.bend`. With `KIT`, the script copies `hash/hash.bend` from the
checkout into `bench-out/src` and rewrites the import there.

For the Ironclad lane, run `qlot install` once in `bench/` to populate the ignored `bench/.qlot`
using `bench/qlfile` and `bench/bench-refs.asd`. The script looks for libraries under
`<CL_LIBS>/dists/*/software/*/`; without Ironclad the lane is skipped with a message. Everything
the run writes is in `bench-out/`, which git ignores; `bench-out/res/<lane>.tsv` holds every call,
`bench-out/results.txt` the table.

| File | What it is |
|---|---|
| `bench.sh` | build, run each lane, print the table |
| `hx.bend` | one call of one hash on a buffer: the core both Bend lanes build |
| `bench.bend` | the native lane's driver |
| `bench.lisp` | the Lisp lanes' driver |

## Cores

Every lane is meant to be timed on one core. Bend's native programs run a parallel call (`a b = f(x) g(y)`) on several cores, and the emitted Lisp runs every call in order on one, so a package that uses parallel calls would not be compared like for like. `bench.sh` therefore records each lane process's wall and CPU seconds (`../cores.sh`, kept in `bench-out/cores.tsv`) and ends its output with a line per lane: a process with more CPU seconds than wall seconds used more than one core, and the line says so. A run on 2026-11-23:

```text
cores: CPU seconds / wall seconds of each lane's processes
  native      1 processes, wall     2.62 s, CPU     0.74 s, at most 0.28: one core
  cl          1 processes, wall     1.31 s, CPU     1.30 s, at most 0.99: one core
  ironclad    1 processes, wall     1.10 s, CPU     1.06 s, at most 0.96: one core
```
