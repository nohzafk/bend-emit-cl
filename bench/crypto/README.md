# crypto

The speed of the hashes, ciphers and MACs in BendHub's `bend-collections` package in three lanes on
the same bytes: built natively by Bend, emitted to Common Lisp by bend-emit-cl, and Ironclad.

```sh
bench/crypto/bench.sh [--reps N] [op ...]
bench/crypto/census.sh [op ...]
```

With no op names, both scripts run all 13 ops. For example, `bench/crypto/bench.sh poly1305 sha256`
runs just those two ops in each lane. The benchmark makes 7 calls per op by default.

The benchmark prints, per op, the bytes of its message, the fastest call of each lane in ms, the emitted Lisp as
a multiple of the native lane, the heap the last emitted-Lisp call allocated, whether the answers
check, and then each op's answer. It exits 1 when an op's answers differ or a lane printed none for
it, naming the op; 2 when a build fails. The first run also compiles Ironclad.

## Ops and input

Every op's message is 1,048,576 bytes (1 MiB); byte `i` is `i mod 251`, as in `bench/hash`. The slowest
call of the emitted-Lisp lane in the run below, of `chacha20poly1305`, took 0.39 s, so no op runs on
fewer bytes.

The hashes:

| op | function called | signature | input as the function takes it |
|---|---|---|---|
| `sha256` | `sha256_bytes` of `src/crypto/sha/sha256.bend` | `(bytes: List<&2, U32>) -> List<&2, U32>` | a list of the bytes, each a `U32` < 256; the digest is its 32 bytes |
| `sha256.packed` | `sha256` of `src/crypto/sha/packed/sha256.bend` | `(words: Array<U32>, byte_length: Nat) -> Maybe<&1,Array<U32>>` | an array of 16,384 words, four bytes each, most significant byte first, and the byte count; the digest is eight words, most significant byte first |
| `sha512` | `sha512` of `src/crypto/sha512/sha512.bend` | `(bytes: List<&2, U32>) -> List<&2, U32>` | a list of the bytes; the digest is its 64 bytes |
| `sha3_256` | `sha3_256` of `src/crypto/sha3/sha3_256.bend` | `(bytes: List<&2, U32>) -> List<&2, U32>` | a list of the bytes; the digest is its 32 bytes |
| `blake2b` | `blake2b` of `src/crypto/blake/blake2b/blake2b.bend` (BLAKE2b-512, unkeyed) | `(words: Array<U32>, byte_length: Nat) -> Maybe<&1,Array<U32>>` | an array of 16,384 words, four bytes each, least significant byte first, and the byte count; the digest is sixteen words, least significant byte first |
| `blake2s` | `blake2s` of `src/crypto/blake/blake2s/blake2s.bend` (BLAKE2s-256) | `(a: Array<U32>, length: Nat) -> Maybe<&1,Array<U32>>` | as `blake2b`; the digest is eight words |
| `blake3` | `blake3` of `src/crypto/blake/blake3/blake3.bend` | `(words: Array<U32>, byte_length: Nat) -> Maybe<&1,Array<U32>>` | as `blake2b`; the digest is eight words |

The ciphers and MACs take byte lists, each byte a `U32` < 256, and fixed constants: a 32-byte key
whose byte `i` is `i` (0x00 to 0x1f), a 12-byte nonce whose byte `i` is `i` (0x00 to 0x0b), and 13
bytes of associated data whose byte `i` is `i` (0x00 to 0x0c). Every lane uses the same ones.

| op | function called | signature | arguments |
|---|---|---|---|
| `chacha20` | `chacha20` of `src/crypto/chacha/chacha20.bend` (RFC 8439 2.4) | `(+key_bytes: List<&2, U32>, counter: U32, +nonce_bytes: List<&2, U32>, +plaintext: List<&2, U32>) -> Maybe<&2, List<&2, U32>>` | key, block counter 1, nonce, message; the result is the ciphertext |
| `poly1305` | `poly1305` of `src/crypto/poly1305/poly1305.bend` (RFC 8439 2.5) | `(+key: List<&2, U32>, +msg: List<&2, U32>) -> Maybe<&2, List<&2, U32>>` | key (r ‖ s), message; the result is the 16-byte tag |
| `chacha20poly1305` | `encrypt` of `src/crypto/aead/chacha20poly1305.bend` (RFC 8439 2.8) | `(+key: List<&2, U32>, +nonce: List<&2, U32>, +aad: List<&2, U32>, +pt: List<&2, U32>) -> Maybe<&2, List<&2, U32>>` | key, nonce, associated data, message; the result is ciphertext ‖ tag |
| `aes256` | `expand_key` once, then `encrypt_block` per block, of `src/crypto/aes/aes.bend` (FIPS 197, AES-256) | `expand_key(+key: List<&2, U32>) -> Maybe<&2, Schedule>`, `encrypt_block(sched: Schedule, block: List<&2, U32>) -> Maybe<&2, List<&2, U32>>` | key; the message as 65,536 lists of 16 bytes; the result is the 65,536 ciphertext blocks |
| `aes256gcm` | `aes256_gcm_encrypt` of `src/crypto/aesgcm.bend` (SP 800-38D) | `(+key: List<&2, U32>, +nonce: List<&2, U32>, +aad: List<&2, U32>, +pt: List<&2, U32>) -> Maybe<&2, List<&2, U32>>` | key, nonce, associated data, message; the result is ciphertext ‖ tag |
| `hmac_sha256` | `sign` of `src/crypto/mac.bend` (RFC 2104) | `(+key: List<&2, U32>, msg: List<&2, U32>) -> List<&2, U32>` | key, message; the result is the 32-byte tag |

The package has AES as a block cipher and inside GCM, and no other mode over a message, so `aes256`
is ECB: `op.aes256` in `cx.bend` expands the key and runs a loop of its own that calls
`encrypt_block` on each block and conses the result onto the blocks done. Its message size must be
a multiple of 16.

The paths are inside the package, imported from the hub as `bend-collections@1.0.0.0`.

## Lanes

| lane | what runs |
|---|---|
| native | One program per op. `bench.sh` writes a `main.bend` that calls `B.start(~B.op.<op>)` of `bench.bend` and builds it with `bend -o`; the program takes the call count and the byte count |
| cl | `cx.bend` emitted by bend-emit-cl as `bench/hash` emits its core, compiled by SBCL; one SBCL process per op, in which `bench.lisp` calls `cx.bend`'s functions |
| ironclad | Ironclad under SBCL, one process per op, on a `(simple-array (unsigned-byte 8) (*))`: `digest-sequence` with `:sha256`, `:sha512`, `:sha3/256`, `:blake2` (BLAKE2b-512) and `:blake2s` (BLAKE2s-256); `make-cipher :chacha` with the 12-byte nonce, `keystream-position` 64 (block counter 1) and `encrypt`; `make-mac :poly1305`; `make-cipher :aes :mode :ecb` and `encrypt`; `make-authenticated-encryption-mode :gcm :cipher-name :aes`, `encrypt-message` with the associated data and `produce-tag`; `make-mac :hmac` with `:sha256`. A MAC is `update-mac` then `produce-mac`. Ironclad has no BLAKE3 and no ChaCha20-Poly1305 of RFC 8439 |

Both Bend lanes run the same Bend code, `cx.bend`. For each call they build the input with
`input.list`, `input.be`, `input.le`, `input.args` (key, nonce, associated data and message) or
`input.blocks` (key and message blocks), read the clock, call `op.<op>`, read the clock, and turn the
result into lowercase hex with `check.bytes`, `check.be8`, `check.le8`, `check.le16`, `check.cipher`,
`check.aead`, `check.mac` or `check.aes`. `op.<op>` calls the package function above and does nothing
else, but for `aes256`'s loop; the array ops take the array and byte count as one pair and take it
apart before the call, the cipher and MAC ops take their arguments as one record. What the timer
covers: that call. Building the input, the lists included, and the hex are not timed. The input is
built anew for each call, since an array passed to the package is consumed. The Ironclad lane builds
its message vector once per process and times the call alone: for a hash `digest-sequence`, which
makes its digest object inside the timer; for a cipher or MAC, making the cipher, MAC or mode object
from the key and nonce, running it over the message, and the output vector; turning the result into
hex is not timed.

The native lane reads bend-kit's `Time.mono.us`, the Lisp lanes `get-internal-real-time`, both in
µs. Each Lisp lane runs a full GC before its first call of an op. The heap allocated is
`sb-ext:get-bytes-consed` across the timed call.

## Allocation census

`bench/crypto/census.sh [op ...]` reports allocations by type for one call per op in the emitted
Lisp lane. Like the [text census](../text/README.md#allocation-census), it emits the core in heap
mode, warms up the op and prepares its fresh input outside an SBCL arena, then runs one call inside
the arena where nothing is collected. It counts the objects left there by type, sorted by bytes.
All cons cells count as `CONS`, regardless of their use. The total is in bytes; compare it with
`bench.sh`'s `cl MB` (decimal MB, rounded to one decimal place). Small allocations can register as
zero in the benchmark's heap counter even when the arena counts objects. The census runs separately
and does not affect benchmark timings. It honors `COLLECTIONS` and `BEND_EMIT_CL`; it does not load
Ironclad or use `CL_LIBS`.

For example, `bench/crypto/census.sh poly1305`:

```text
crypto poly1305: 785.4 MB in the arena, 49087192 objects

     count        bytes  share  type
  49087191    785395056 100.0%  CONS
         1           32   0.0%  BEND-SOME
  49087192    785395088 100.0%  total
```

## How answers are checked

An op's answer is lowercase hex: for a hash its digest; for a MAC its tag; for `chacha20` and
`aes256` `FIRST:LAST`, the first 16 and the last 16 bytes of the ciphertext; for the AEAD ops
`FIRST:LAST:TAG`, those of the ciphertext and the 16-byte tag. Every call of every lane must print
the same answer for an op, and where Ironclad has the algorithm, that answer must be Ironclad's: for
every op but `blake3` and `chacha20poly1305`, Ironclad is the reference. For BLAKE3 there is no
reference: this machine has neither `b3sum` nor Python's `blake3` module. For ChaCha20-Poly1305,
Ironclad has the ChaCha20 cipher and the Poly1305 MAC but not their RFC 8439 composition (its `:etm`
mode MACs the associated data and ciphertext without the padding, the lengths and the one-time key).
Those two ops are checked only by the native and emitted-Lisp lanes agreeing. The table's last column
says which check an op passed.

## Results

Apple M3 Max, macOS 27.2.1, 2026-11-23. `bend-collections` 1.0.0.0, Bend 2.0.40, bend-emit-cl
fdf40b3, SBCL 2.6.10, Ironclad 0.61. Fastest of 7 calls, ms; `x` is cl ÷ native. cl MB is heap
allocated on the last call of the emitted-Lisp lane, rounded to one decimal place.

| op | bytes | native | cl | x | cl MB/call | ironclad |
|---|---:|---:|---:|---:|---:|---:|
| sha256 | 1,048,576 | 5.00 | 11.51 | 2.3 | 0.0 | 5.74 |
| sha256.packed | 1,048,576 | 2.31 | 9.43 | 4.1 | 0.0 | 5.75 |
| sha512 | 1,048,576 | 20.70 | 19.33 | 0.9 | 46.5 | 4.33 |
| sha3_256 | 1,048,576 | 18.01 | 9.22 | 0.5 | 23.1 | 3.13 |
| blake2b | 1,048,576 | 1.99 | 7.91 | 4.0 | 0.0 | 2.26 |
| blake2s | 1,048,576 | 1.32 | 4.72 | 3.6 | 0.0 | 3.85 |
| blake3 | 1,048,576 | 1.01 | 4.26 | 4.2 | 0.2 | — |
| chacha20 | 1,048,576 | 25.43 | 14.66 | 0.6 | 51.1 | 7.69 |
| poly1305 | 1,048,576 | 435.19 | 106.60 | 0.2 | 785.4 | 1.01 |
| chacha20poly1305 | 1,048,576 | 480.71 | 173.28 | 0.4 | 870.0 | — |
| aes256 | 1,048,576 | 131.06 | 198.25 | 1.5 | 37.7 | 5.85 |
| aes256gcm | 1,048,576 | 189.46 | 232.15 | 1.2 | 135.3 | 12.81 |
| hmac_sha256 | 1,048,576 | 5.07 | 11.46 | 2.3 | 0.0 | 5.77 |

Every call of every lane printed the same answer for its op, and for every op but `blake3` and
`chacha20poly1305` it was Ironclad's:

| op | answer |
|---|---|
| sha256, sha256.packed | `631b84027d6b9e52b539c4e8373622d23032dfadc64d60af87339c9037e4f769` |
| sha512 | `67dad569eefc986a3b2424f5516d5a0284bb53d7b52d75f5ed881a6830a95765ccc82bc48752fb693422579f11dc9a400561ec1885af9eeef703dbbd312d4fd0` |
| sha3_256 | `eec77e4d80484c04a505e6203c3822c67e13ce186fec1ea01e56961dcd7261ca` |
| blake2b | `797c6241704933d0c62cea0793db1dd5c65ffd258f8340d394d2cd26b7bf537046ebb5914fb1fae7635ce1f379fb819abc57ad509c015bb4dba4bc981bb1c446` |
| blake2s | `627d07f94f87954340a1215d9be99e5c7263ab96e569369613d2811f9ae71b64` |
| blake3 | `74cb441fd087764ca9c3694da742ebe30cbeb3060a17009ca81825c7a8d10343` |
| chacha20 | `89fa0a032d12a347bf8a35f89410006c:900ac90f95dc2f14c2809810b6ceaba2` |
| poly1305 | `416704bd6d0a132ca1155fbb6299caa7` |
| chacha20poly1305 | `89fa0a032d12a347bf8a35f89410006c:900ac90f95dc2f14c2809810b6ceaba2:4b4f766abdf42ec04e0bffc954d8877a` |
| aes256 | `5a6e045708fb7196f02e553d02c3a692:704b6d7597af8a7fc1b640c88182cbac` |
| aes256gcm | `4703d418c1e0c41c85489d80bde47662:12623031f91eef14c277790e44c8f147:a7e9ecddc1377dc32f6692d9ccc5d8b7` |
| hmac_sha256 | `0488bc456dd67f84091667afeba700d9b63be825bdd95b2af903216c5ffd95ef` |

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
| package | `bend-collections@1.0.0.0` from BendHub, as imported by `cx.bend` | `COLLECTIONS=<a copy of bend-collections>` |
| bend | `$BEND` if set; else `$BEND_TOOLCHAINS/bend-<v>/bin/bend`, `<v>` from this repository's `BEND_VERSION`; else `bend` on `PATH` | `BEND=<binary>` pins one binary; `BEND_TOOLCHAINS=<dir>` names the directory of `bend-<v>` builds |
| emitter | the bend-emit-cl checkout containing `bench/` | `BEND_EMIT_CL=<checkout>` |
| Ironclad and its dependencies | `bench/.qlot`, from the Quicklisp dist pinned by `bench/qlfile.lock` | `CL_LIBS=<a .qlot directory>` |

It needs bend, bun and SBCL. Bend fetches any missing BendHub packages, including
`bend-kit-time@0.3.0.0`, which supplies the native lane's clock. To measure another released
version, change the imports in `cx.bend`. With `COLLECTIONS`, the script copies the copy's `src/`
into `bench-out/src/collections/` and rewrites the imports there. The ops and their byte counts are
the two `ops=` lines at the head of `bench.sh`.

For the Ironclad lane, run `qlot install` once in `bench/`, as for `bench/hash`. Without Ironclad
the lane is skipped with a message, and no op has a reference. Everything the run writes is in
`bench-out/`, which git ignores; `bench-out/res/<lane>.tsv` holds every call,
`bench-out/results.txt` the table.

| File | What it is |
|---|---|
| `bench.sh` | build, run each lane, print the table |
| `cx.bend` | per op: its input, the one call, the answer as hex; the core both Bend lanes build |
| `bench.bend` | the native lane's driver |
| `bench.lisp` | the Lisp lanes' driver |

## Cores

Every lane is meant to be timed on one core. Bend's native programs run a parallel call (`a b = f(x) g(y)`) on several cores, and the emitted Lisp runs every call in order on one, so a package that uses parallel calls would not be compared like for like. `bench.sh` therefore records each lane process's wall and CPU seconds (`../cores.sh`, kept in `bench-out/cores.tsv`) and ends its output with a line per lane: a process with more CPU seconds than wall seconds used more than one core, and the line says so. A run on 2026-11-23:

```text
cores: CPU seconds / wall seconds of each lane's processes
  native     13 processes, wall    10.77 s, CPU    10.05 s, at most 0.99: one core
  cl         13 processes, wall     7.30 s, CPU     7.17 s, at most 1.00: one core
  ironclad   13 processes, wall     4.39 s, CPU     4.29 s, at most 1.00: one core
```
