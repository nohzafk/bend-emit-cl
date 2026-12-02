# Bench

## In this directory

| Files | What they do |
|---|---|
| [`crypto/`](crypto/README.md) | bend-collections' hashes, ciphers and MACs: native Bend, emitted Lisp and Ironclad, with an emitted-Lisp allocation census. |
| [`hash/`](hash/README.md) | bend-kit's `hash`: native Bend, emitted Lisp and Ironclad. |
| [`regex/`](regex/README.md) | bend-kit's `regex`: a differential test against Go's `regexp`, and speed of emitted Lisp against native Bend and cl-ppcre. |
| [`text/`](text/README.md) | bend-kit's text packages (JSON, CSV and Markdown): native Bend and emitted Lisp. |
| `qlfile`, `qlfile.lock`, `bench-refs.asd` | Reference libraries for the crypto, hash and regex benchmarks; run `qlot install` once in `bench/` to populate the ignored `bench/.qlot`. |
| `score/` | Counts and comparisons of emitted output (`static.ts`, `passes.ts`, `defs.ts`, `names.ts`, `notes.sh`, `diff.ts`); each says what it does at its head. |

What is not a benchmark is in `tools/`: `tools/hub/hub-sweep.py` (see [BendHub's pure packages](#bendhubs-pure-packages)) and `tools/gen-same.ts`, which says whether two generated trees hold the same Lisp.

## BendHub's pure packages

`tools/hub/hub-sweep.py <work-dir>` emits every pure package of the hub and compiles
the output in SBCL. It needs the network the first time: what it fetches stays in
`<work-dir>` (about 60 MB), and a unit that has a result is not run again. The
header of the script lists the outcomes; the last run is in
[`docs/conformance.md`](../docs/conformance.md), section 4. It exits 1 when a unit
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
tools/hub/hub-sweep.py "$work" --run --unit bend-collections spec/crypto/poly1305.bend
```

The runner prints the count, paths and hashes before it fetches package bodies
or compiles. A missing unit stops the whole replay. Results go under a new
`replay-*` directory in the work directory: every selected unit is compiled
afresh without changing the original sweep. Ordinary sweeps still resume.

The last run with `--run` (549 units, 5 cases a function, 6 jobs, 21 minutes): 309 units
equal, 138 with no function the tool can call, 102 specification files not run, none that
fails and none past the time limit. Of 28,008 public functions 23,041 were compared, on
113,949 cases: 113,307 equal, 236 that bend's native build did not answer, 371 whose
answer holds a `Char` that is no Unicode scalar, 35 at a limit. No case had the Lisp give
another value than bend. Runs that ended at their time limit took 390 s in all, in 17
units.

Most of the 236 cases not run are in the Argon2 files of `bend-collections`
(`src/crypto/argon2/`, 212 cases). One unit needs more than the default budget:
`bend-kit-markdown`'s native build overflows its stack on one input of `adv.go`, the tool
then builds each of its 354 functions alone, and that takes 7 minutes
(`--run-budget 600 --run-timeout 660`).

`--run-budget SECONDS` is the time the tool may spend asking for one unit's answers
(default 300 s); the functions it has not reached by then are reported as not run.
