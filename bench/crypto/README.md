# crypto

The speed of the hashes in BendHub's `bend-collections` package in three lanes on the same bytes:
built natively by Bend, emitted to Common Lisp by bend-emit-cl, and Ironclad's own digests.

```sh
bench/crypto/bench.sh             # 7 calls per op
bench/crypto/bench.sh --reps 15
```

It prints, per op, the bytes hashed, the fastest call of each lane in ms, the emitted Lisp as a
multiple of the native lane, the heap the last emitted-Lisp call allocated, whether the digests
check, and then each op's digest. It exits 1 when an op's digests differ or a lane printed none for
it, naming the op; 2 when a build fails. The first run also compiles Ironclad.

## Ops and input

Every op hashes 1,048,576 bytes (1 MiB); byte `i` is `i mod 251`, as in `bench/hash`.

| op | function called | signature | input as the function takes it |
|---|---|---|---|
| `sha256` | `sha256_bytes` of `src/crypto/sha/sha256.bend` | `(bytes: List<&2, U32>) -> List<&2, U32>` | a list of the bytes, each a `U32` < 256; the digest is its 32 bytes |
| `sha256.packed` | `sha256` of `src/crypto/sha/packed/sha256.bend` | `(words: Array<U32>, byte_length: Nat) -> Maybe<&1,Array<U32>>` | an array of 16,384 words, four bytes each, most significant byte first, and the byte count; the digest is eight words, most significant byte first |
| `sha512` | `sha512` of `src/crypto/sha512/sha512.bend` | `(bytes: List<&2, U32>) -> List<&2, U32>` | a list of the bytes; the digest is its 64 bytes |
| `sha3_256` | `sha3_256` of `src/crypto/sha3/sha3_256.bend` | `(bytes: List<&2, U32>) -> List<&2, U32>` | a list of the bytes; the digest is its 32 bytes |
| `blake2b` | `blake2b` of `src/crypto/blake/blake2b/blake2b.bend` (BLAKE2b-512, unkeyed) | `(words: Array<U32>, byte_length: Nat) -> Maybe<&1,Array<U32>>` | an array of 16,384 words, four bytes each, least significant byte first, and the byte count; the digest is sixteen words, least significant byte first |
| `blake2s` | `blake2s` of `src/crypto/blake/blake2s/blake2s.bend` (BLAKE2s-256) | `(a: Array<U32>, length: Nat) -> Maybe<&1,Array<U32>>` | as `blake2b`; the digest is eight words |
| `blake3` | `blake3` of `src/crypto/blake/blake3/blake3.bend` | `(words: Array<U32>, byte_length: Nat) -> Maybe<&1,Array<U32>>` | as `blake2b`; the digest is eight words |

The paths are inside the package, imported from the hub as `bend-collections@1.0.0.0`.

## Lanes

| lane | what runs |
|---|---|
| native | One program per op. `bench.sh` writes a `main.bend` that calls `B.start(~B.op.<op>)` of `bench.bend` and builds it with `bend -o`; the program takes the call count and the byte count |
| cl | `cx.bend` emitted by bend-emit-cl as `bench/hash` emits its core, compiled by SBCL; one SBCL process per op, in which `bench.lisp` calls `cx.bend`'s functions |
| ironclad | Ironclad under SBCL, one process per op: `digest-sequence` with `:sha256`, `:sha512`, `:sha3/256`, `:blake2` (BLAKE2b-512) and `:blake2s` (BLAKE2s-256) on a `(simple-array (unsigned-byte 8) (*))`. Ironclad has no BLAKE3 |

Both Bend lanes run the same Bend code, `cx.bend`. For each call they build the input with
`input.list`, `input.be` or `input.le`, read the clock, call `op.<op>`, read the clock, and turn the
digest into lowercase hex with `check.bytes`, `check.be8`, `check.le8` or `check.le16`. `op.<op>`
calls the package function above and does nothing else; the array ops take the array and byte count
as one pair and take it apart before the call. What the timer covers: that call. Building the
input, the list included, and the hex are not timed. The input is built anew for each call, since an
array passed to the package is consumed. The Ironclad lane builds its byte vector once per process
and times `digest-sequence` alone, which makes its digest object inside the timer; turning the
digest into hex is not timed.

The native lane reads bend-kit's `Time.mono.us`, the Lisp lanes `get-internal-real-time`, both in
µs. Each Lisp lane runs a full GC before its first call of an op. The heap allocated is
`sb-ext:get-bytes-consed` across the timed call.

## How answers are checked

An op's answer is its digest in lowercase hex. Every call of every lane must print the same digest
for an op, and where Ironclad has the algorithm, that digest must be Ironclad's: for every op but
BLAKE3, Ironclad is the reference. For BLAKE3 there is no reference: this machine has neither
`b3sum` nor Python's `blake3` module, so BLAKE3 is checked only by the native and emitted-Lisp lanes
agreeing. The table's last column says which check an op passed.

## Results

Apple M3 Max, macOS 27.2.1, 2026-11-23. `bend-collections` 1.0.0.0, Bend 2.0.40, bend-emit-cl
258d3c2, SBCL 2.6.10, Ironclad 0.61. Fastest of 7 calls, ms; `x` is cl ÷ native. cl MB is heap
allocated on the last call of the emitted-Lisp lane, rounded to one decimal place.

| op | bytes | native | cl | x | cl MB/call | ironclad |
|---|---:|---:|---:|---:|---:|---:|
| sha256 | 1,048,576 | 7.39 | 13.49 | 1.8 | 0.0 | 7.26 |
| sha256.packed | 1,048,576 | 2.81 | 11.28 | 4.0 | 0.0 | 8.10 |
| sha512 | 1,048,576 | 28.18 | 27.19 | 1.0 | 63.3 | 5.77 |
| sha3_256 | 1,048,576 | 22.97 | 14.88 | 0.6 | 39.8 | 4.30 |
| blake2b | 1,048,576 | 2.38 | 9.84 | 4.1 | 0.0 | 2.94 |
| blake2s | 1,048,576 | 1.73 | 6.25 | 3.6 | 0.0 | 5.15 |
| blake3 | 1,048,576 | 1.30 | 5.39 | 4.1 | 0.2 | — |

Every call of every lane printed the same digest for its op, and for every op but `blake3` it was
Ironclad's:

| op | digest |
|---|---|
| sha256, sha256.packed | `631b84027d6b9e52b539c4e8373622d23032dfadc64d60af87339c9037e4f769` |
| sha512 | `67dad569eefc986a3b2424f5516d5a0284bb53d7b52d75f5ed881a6830a95765ccc82bc48752fb693422579f11dc9a400561ec1885af9eeef703dbbd312d4fd0` |
| sha3_256 | `eec77e4d80484c04a505e6203c3822c67e13ce186fec1ea01e56961dcd7261ca` |
| blake2b | `797c6241704933d0c62cea0793db1dd5c65ffd258f8340d394d2cd26b7bf537046ebb5914fb1fae7635ce1f379fb819abc57ad509c015bb4dba4bc981bb1c446` |
| blake2s | `627d07f94f87954340a1215d9be99e5c7263ab96e569369613d2811f9ae71b64` |
| blake3 | `74cb441fd087764ca9c3694da742ebe30cbeb3060a17009ca81825c7a8d10343` |

## Where the time of the array ops goes

Looked at for `blake2s`: 87% of the call is in one def, the round of the compression function with its
state and message as 32 `U32` parameters and 16 results; the emitted Lisp is a straight line of adds,
xors and shifts and allocates nothing. SBCL computes them on tagged fixnums: an add of two `U32` is two
instructions (add, mask) and a rotation written as two shifts and an or is five, where C has one each,
and most of the 32 arguments and 16 results go through the stack.

Two variants of the emitted file, edited by hand and timed alone (fastest of 15, ms):

| | blake2s | blake3 | blake2b | sha256.packed |
|---|---:|---:|---:|---:|
| as emitted | 4.72 | 4.34 | 7.82 | 9.34 |
| the rotations as `sb-rotate-byte:rotate-byte` (64 places) | 4.36 | 4.33 | 7.84 | 9.35 |
| and the round inline in the loop over blocks | 27.30 | 12.56 | 7.82 | 9.36 |

`blake2b`'s 64-bit words are records of two `U32`. `sha256.packed` spends its time across some tens of
small defs, one a round, each a wide call.

## Inputs and requirements

| | default | override |
|---|---|---|
| hash package | `bend-collections@1.0.0.0` from BendHub, as imported by `cx.bend` | `COLLECTIONS=<a copy of bend-collections>` |
| bend | `$BEND_TOOLCHAINS/bend-<v>/bin/bend` for the version in this repository's `BEND_VERSION`, else `bend` on `PATH` | `BEND=<binary>` |
| emitter | the bend-emit-cl checkout containing `bench/` | `BEND_EMIT_CL=<checkout>` |
| Ironclad and its dependencies | `bench/.qlot`, from the Quicklisp dist pinned by `bench/qlfile.lock` | `CL_LIBS=<a .qlot directory>` |

It needs bend, bun and SBCL. Bend fetches any missing BendHub packages, including
`bend-kit-time@0.3.0.0`, which supplies the native lane's clock. To measure another released
version, change the imports in `cx.bend`. With `COLLECTIONS`, the script copies the copy's `src/`
into `bench-out/src/collections/` and rewrites the imports there. The ops and their byte counts are
the `ops` line at the head of `bench.sh`.

For the Ironclad lane, run `qlot install` once in `bench/`, as for `bench/hash`. Without Ironclad
the lane is skipped with a message, and no op has a reference. Everything the run writes is in
`bench-out/`, which git ignores; `bench-out/res/<lane>.tsv` holds every call,
`bench-out/results.txt` the table.

| File | What it is |
|---|---|
| `bench.sh` | build, run each lane, print the table |
| `cx.bend` | per op: its input, the one call, the digest as hex; the core both Bend lanes build |
| `bench.bend` | the native lane's driver |
| `bench.lisp` | the Lisp lanes' driver |
