# Bench

## In this directory

| Files | What they do |
|---|---|
| [`crypto/`](crypto/README.md) | bend-collections' hashes, ciphers and MACs: native Bend, emitted Lisp and Ironclad, with an emitted-Lisp allocation census. |
| [`hash/`](hash/README.md) | bend-kit's `hash`: native Bend, emitted Lisp and Ironclad. |
| [`regex/`](regex/README.md) | bend-kit's `regex`: a differential test against Go's `regexp`, and speed of emitted Lisp against native Bend, Bend's JS build and cl-ppcre. |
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
