# Bench

## In this directory

| Files | What they do |
|---|---|
| [`crypto/`](crypto/README.md) | bend-collections' hashes, ciphers and MACs: native Bend, emitted Lisp and Ironclad, with an emitted-Lisp allocation census. |
| [`hash/`](hash/README.md) | bend-kit's `hash`: native Bend, emitted Lisp and Ironclad. |
| [`regex/`](regex/README.md) | bend-kit's `regex`: a differential test against Go's `regexp`, and speed of emitted Lisp against native Bend and cl-ppcre. |
| [`text/`](text/README.md) | bend-kit's text packages (JSON, CSV and Markdown): native Bend and emitted Lisp. |
| `qlfile`, `qlfile.lock`, `bench-refs.asd` | Reference libraries for the crypto, hash and regex benchmarks; run `qlot install` once in `bench/` to populate the ignored `bench/.qlot`. |
| `hub-sweep.py` | See [BendHub's pure packages](#bendhubs-pure-packages). |
| `score-static.ts`, `score-passes.ts`, `score-defs.ts`, `score-names.ts`, `score-diff.ts`, `score-notes.sh`, `gen-same.ts` | Counts and comparisons of emitted output; each says what it does at its head. |

## BendHub's pure packages

`bench/hub-sweep.py <work-dir>` emits every pure package of the hub and compiles
the output in SBCL. It needs the network the first time: what it fetches stays in
`<work-dir>` (about 60 MB), and a unit that has a result is not run again. The
header of the script lists the outcomes; the last run is in
[`docs/techniques.md`](../docs/techniques.md), section 9. It exits 1 when a unit
fails in the emitter or in SBCL.

Add `--run` to compare the values of units that compiled and loaded without
warnings other than style warnings. The conformance tool runs both Bend and
emitted Lisp with the same generated inputs (`--cases N` per comparable public
function, default 5). It runs on a fresh copy of the package so its temporary
files stay out of the fetched library. The sweep keeps each tool log under
`<work-dir>/run/<package>/<hash>/` using the percent-encoded unit path as its
log name. It records the outcome and counts in `run/results.jsonl`; an exception
comparing one unit is reported as `RUN_DIFF` without stopping the sweep.
A unit under a `spec/` directory is a specification (arithmetic by unary
recursion on `Nat`, written to be proved, not run): it is reported as `RUN_SPEC`
and not compared.
Delete `run/` to compare again without re-emitting. `--jobs` and `--only` apply
to both passes; `--run-timeout SECONDS` limits each comparison (default 900 s).
Differences and timeouts are reported but do not change the sweep's exit status.

To replay a failure, copy the exact package name and relative file path from its
result. Repeat `--unit` to select several units. Use the same work directory
without `--refresh` to keep the same package versions, and the original `--cases`
count to generate the same inputs.

```sh
bench/hub-sweep.py "$work" --run --unit bend-collections spec/crypto/poly1305.bend
```

The runner prints the count, paths and hashes before it fetches package bodies
or compiles. A missing unit stops the whole replay. Results go under a new
`replay-*` directory in the work directory: every selected unit is compiled
afresh without changing the original sweep. Ordinary sweeps still resume.

The last run with `--run` (549 units, 5 cases a function): 351 units equal, 161 with no
function the tool can call, 4 that fail and 33 past the time limit. Of 27,767 public
functions 22,110 were compared, on 109,326 cases: 108,786 equal, 162 that neither
bend's interpreter nor its native build answered, 371 whose answer holds a `Char` that
is no Unicode scalar, 6 at a limit. (`bend-kit-unicode`'s `tables.bend`, 13,265
functions, was run alone with `--timeout 1200`: beside five other jobs its Lisp lane
does not end within the tool's 120 s.) No case had the Lisp give another value than bend.
The 4 failing units:

- `bend-collections` and `bend-collections-laws-crypto`, `spec/crypto/poly1305.bend`
  and `spec/crypto/curve25519/x25519.bend`: a generated input takes `half` of
  `spec/lib/common.bend`, a recursion as deep as its argument, past the control stack
  twice, which ends the SBCL process; bend's native build overflows its stack on the
  x25519 input too. The tool then counts the whole function as failed.
- `bend-kit-regex`, `rep`: bend refuses the printer it generates for the native
  witness of one case (`main.show5` uses `main.show4` before its body).

The 33 units past the limit are the curves, Argon2 and the 64-bit arithmetic of
`bend-collections`, `bend-kit-f64` and `gralha-coverage`; where their time goes is
not looked at.
