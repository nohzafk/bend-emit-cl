# Testing & Verification Architecture

The emitter is checked in eight layers, from the style of its TypeScript to whole BendHub packages run against Bend's native build. Each layer catches a kind of fault the others do not see. The rule over all of them is the one in [`AGENTS.md`](../AGENTS.md): **a check that is slow is a broken check**. Its budgets, the rules of a run and which checks a change needs are there; this page says what each layer is and what it checks.

For the differential harness, failure shrinking and the BendHub sweep results, see [Verification, Differential Testing & Benchmarks](conformance.md). For the IR and the passes under test, see [IR Design, Pass Pipeline & Whole-Image Architecture](ir-and-pipeline.md).

---

## 1. The Eight Layers

The budget is `AGENTS.md`'s, for an idle Apple M3 Max. The measured time is one run on that machine; the load average is what `uptime` said around the run, and a load above the cores a check uses makes its time an upper bound, not a measurement.

| Layer | Entry point / files | What it checks | Budget | Measured |
|---|---|---|---:|---:|
| **1. Style** | [`tools/check-style.ts`](../tools/check-style.ts), [`biome.json`](../biome.json), [`test/check-style.test.ts`](../test/check-style.test.ts) | Biome's layout, a definition's head on one line and an import or export list on one line, over `src/`, `test/`, `bench/` and `tools/`. | 1 s | 0.2 s (load 2) |
| **2. Typecheck** | [`tools/typecheck.ts`](../tools/typecheck.ts) | `tsc --noEmit` over the project; the diagnostics of Bend's source in `vendor/bend` are counted and left out. | — | 0.9 s (load 2) |
| **3. IR and passes, white box** | [`test/ir.test.ts`](../test/ir.test.ts), `test/pass-*.test.ts`, [`test/bounded.test.ts`](../test/bounded.test.ts), [`test/sums.test.ts`](../test/sums.test.ts), [`tools/check-pass.sh`](../tools/check-pass.sh) | Units built by hand in the value or machine phase: each pass's rewrites, its `--report` lines, and [`validate()`](../src/ir/validate.ts) on the result. | 15 s a pass edit | 1 to 9 s (load 6 to 10) |
| **4. SBCL compilation and runtime** | [`test/unit.ts`](../test/unit.ts), every `test/*.test.ts` on 4 workers | Every fixture compiles with no warning and no style warning; the shape of emitted defs; allocation ceilings; GC retention; F32 edge values against native Bend; the strictness boundary; threads; `--image`; `--debug`, `--report` and origin maps; and the test tools themselves. | 45 s | 42 s (load 2); 48 s (load 22) |
| **5. Differential conformance** | [`test/conformance.ts`](../test/conformance.ts), [`test/conformance-answer.ts`](../test/conformance-answer.ts) | The emitted Lisp under SBCL against Bend's native build (`bend -o`) on the same seeded inputs: printed values compared byte for byte, round counts and sizes capped from `describe()`, every wait named, `--modules`, `--debug` and `--arena` modes, failures shrunk into `--repro` records. | in `./test.sh` | in `./test.sh` |
| **6. Program templates** | [`test/templates.ts`](../test/templates.ts), [`test/variants.ts`](../test/variants.ts), [`variants.sh`](../variants.sh) | 11 templates write well-typed programs, in one file or in several modules emitted as an `--image`; `bend --check-only` must take each; then conformance; a failure is shrunk by its settings, then by its inputs. | in `./test.sh` (the fixed set) | 12 s for the 30 fixed variants |
| **4 to 6 together** | [`test.sh`](../test.sh) | Style, typecheck, the unit tests, every conformance fixture and the fixed variants, in a pool of `JOBS` parts. | 10 min | 75 s (load 6) |
| **7. BendHub packages** | [`tools/hub/hub-sweep.py`](../tools/hub/hub-sweep.py), [`test/hub-sweep.test.ts`](../test/hub-sweep.test.ts), [`test/hub-sweep-py.test.ts`](../test/hub-sweep-py.test.ts) | Every pure BendHub package emitted and compiled in SBCL, each unit given one of ten classes; with `--run`, compared by value against Bend's native build. Results in `results.jsonl`; `--unit` replays one unit. | 5 min (compile); hours (`--run`) | 756 s on an empty work dir, fetching included (load 3 to 23): 572 units of 158 packages |
| **8. Oracles, host cores, census** | [`bench/regex/`](../bench/regex/README.md), [`bench/crypto/census.lisp`](../bench/crypto/census.lisp), [`bench/cores.sh`](../bench/cores.sh), [`tools/gen-same.ts`](../tools/gen-same.ts), [`bench/score/`](../bench/score/), a host's generator that writes such a report directory | `bend-kit-regex` against Go's `regexp` (43,000 cases); the objects a call leaves in an arena; the cores each lane's processes used; whether two generated trees hold the same forms; the score of emitted defs; a host application's cores against Bend's native build, also with `--arena-check`. | 2 min (host cores) | host cores: 74 of 74 equal in 216 s (load 19 to 90) |

---

## 2. What Each Layer Catches

### The compiler checks its own IR

[`unitCheck()`](../src/lower/heads.ts) runs [`validate()`](../src/ir/validate.ts) on the unit in every compilation, not only in tests ([`src/pipeline.ts`](../src/pipeline.ts)):

1. **After `lower-machine`** (the `check` stage): the machine-phase bodies, and the value-phase body a def keeps beside its machine body.
2. **After `fwd/build/frames`** ([`loopsCl()`](../src/pass/loops.ts)): the unit with its loop forms.
3. **After `reuse`** ([`reuseCells()`](../src/pass/reuse.ts)): `Fill` writes only a parameter, at an end; a read of a filled parameter only takes it apart, returns it, hands it on or is another `Fill`'s target, and never in a closure.
4. **After `tails`** (`markTails`): the unit as `renderDefs()` prints it, after [`tailsCl()`](../src/pass/tails.ts) has marked the defs with no declared result and dropped the types said around their tail calls.

`validate()` checks that a variable is read in its scope, how many values each form gives against how many are expected, the types of a call's arguments against the callee's parameters, and that no machine-only node is in the value phase. A unit that fails stops the compilation with `the unit is not well formed`, which `hub-sweep.py` classes as `EMIT_CL_FAIL`, a defect of the emitter, not as a refusal. On a host application's image each of these checks takes 60 to 230 ms of an emit of 4.5 to 11 s.

### Per-pass tests and `tools/check-pass.sh`

Most passes under `src/pass/` have a test file that builds IR by hand: `test/pass-<pass>.test.ts`, or `test/<pass>.test.ts` for `bounded`, `sums` and `tables`. Such a test reaches cases a fixture may not, such as `bounded`'s stack bound of 256 rounds (`DEPTH`) or `cursor`'s cap of 8 twins a def (`CUR_TWINS`). While a pass is being changed, [`tools/check-pass.sh`](../tools/check-pass.sh) runs its test file and then the fixtures named, under one limit of 30 s:

```sh
tools/check-pass.sh cursor cursor cursor_default cursor_spans   # 7.6 s
tools/check-pass.sh products pairs records                      # 9.4 s
tools/check-pass.sh bounded                                     # 5.0 s
tools/check-pass.sh sums                                        # 7.6 s
```

### SBCL compilation and runtime (`test/unit.ts`)

[`test/unit.ts`](../test/unit.ts) divides the `test/*.test.ts` files among 4 Bun workers (`UNIT_JOBS`) by their measured seconds.

- **No warnings** ([`test/emit-cl.test.ts`](../test/emit-cl.test.ts)): every `.bend` file in `test/fixtures/` is compiled in one SBCL, and a `warning` or `style-warning` fails the test with its text. `test/conformance.ts` muffles warnings while it compares values, so this is the test that holds the emitted code to no warnings.
- **Shape of the emitted Lisp** ([`test/emit-cl.test.ts`](../test/emit-cl.test.ts), [`test/print-def.test.ts`](../test/print-def.test.ts), [`test/tidy.test.ts`](../test/tidy.test.ts), [`test/def-text.ts`](../test/def-text.ts)): a def's text is read as forms; the tests check that a pair is not boxed (`make-tuple`), that walkers carry cursors, and the layout rules.
- **Allocation and stack**: `sb-ext:get-bytes-consed` around walks of 50,000-character strings, and loops of 1,000,000 rounds on the default stack (`lazy`, `sink`, `sums`).
- **GC retention**: for `cursor_capture`, a closure over an empty slice of a 1,000,000-character string; after `sb-sys:scrub-control-stack` and `(sb-ext:gc :full t)` a weak pointer to the base string must be empty.
- **Strictness boundary** ([`test/boundary-native.test.ts`](../test/boundary-native.test.ts)): each row of [`test/fixtures/boundary.bend`](../test/fixtures/boundary.bend) runs on SBCL and on Bend's native build, and each lane's outcome (a value, the Nat cap of 2^48-1, or an allocation failure) is the row's. A value is computed where it is written, and not where control does not reach (an untaken arm, the second operand of `Bool.and` or `Bool.or` once the first decides).
- **F32** ([`test/emit-cl.test.ts`](../test/emit-cl.test.ts)): unary and binary operations, `F32.to_u32`, `F32.show` and comparisons with NaN against native Bend's answers on ±0, ±Inf, NaNs, subnormals and boundary normals, with no floating-point trap.
- **Threads** ([`test/concurrency.test.ts`](../test/concurrency.test.ts)): `rope-race.lisp`, `thunk-race.lisp` and `thunk-share.lisp`, 300 to 3,000 rounds on 8 or 12 threads: a concatenation read at once by all, a thunk forced at once by all (its function runs once, also when it signals), and closures that share one value.
- **Images** ([`test/image.test.ts`](../test/image.test.ts)): the files and packages of `--image`, `NAMES.json`, names across modules, twins in their def's module, hash imports from BendHub's cache, Base pruned by default and whole with `--full-base`, `importOnly` modules, modules with `entries`, and the manifests that are refused.
- **Origins, `--debug`, `--report`** ([`test/origins.test.ts`](../test/origins.test.ts), [`test/debug.test.ts`](../test/debug.test.ts), [`test/report.test.ts`](../test/report.test.ts)): each compiled def has its origin in its header and in the `.map.json`; for every fixture, `--debug` changes only the policy lines and `--report` changes neither the `.lisp` nor the map; a backtrace under `--debug` is translated to Bend defs.

### The test tools are tested

A defect in the harness can hide a defect of the emitter, so the harness has tests of its own:

- [`test/repro.test.ts`](../test/repro.test.ts) and [`test/variants.test.ts`](../test/variants.test.ts) copy the harness to a temporary directory, plant a fault in it (`REPRO_TEST_MUTATE`, `VARIANTS_TEST_MUTATE`), and check that the difference is found, shrunk and recorded, and that the record replays by itself.
- [`test/conform-waits.test.ts`](../test/conform-waits.test.ts), [`test/conform-retry.test.ts`](../test/conform-retry.test.ts), [`test/conform-wait-report.test.ts`](../test/conform-wait-report.test.ts), [`test/conform-concurrent.test.ts`](../test/conform-concurrent.test.ts), [`test/conform-opaque.test.ts`](../test/conform-opaque.test.ts), [`test/conform-sizes.test.ts`](../test/conform-sizes.test.ts) and [`test/conform-cyclic-printer.test.ts`](../test/conform-cyclic-printer.test.ts) run `conformance.ts` with scripted `BEND` and `SBCL` stand-ins.
- [`test/unit-runner.test.ts`](../test/unit-runner.test.ts), [`test/hub-sweep.test.ts`](../test/hub-sweep.test.ts), [`test/hub-sweep-py.test.ts`](../test/hub-sweep-py.test.ts), [`test/gen-same.test.ts`](../test/gen-same.test.ts) and `test/score-*.test.ts` test the runner, the hub sweep, the tree comparison and the scores.

---

## 3. The Fixtures

The `.bend` files in [`test/fixtures/`](../test/fixtures/) are each in one of two lists in [`test.sh`](../test.sh), and a test in [`test/emit-cl.test.ts`](../test/emit-cl.test.ts) fails when a file is in neither or in both:

- **`FIXTURES`**: compared by value against Bend's native build (`--cases 15 --seed 1`, and `--arena` for `arena`) on every `./test.sh`.
- **`NON_CONFORM_FIXTURES`**, checked elsewhere:
  - `boundary`: row by row on both lanes in [`test/boundary-native.test.ts`](../test/boundary-native.test.ts), each row with the outcome it must have.
  - `carried`: a module that `carried_user` (in `FIXTURES`) imports.
  - `counts`, `paths`, `sizes`: the marks `describe()` gives parameters, in `test/describe-*.test.ts`; `counts` and `sizes` hold `@unsafe` defs written for those marks.
  - `tables-user`: an `importOnly` module of an image in [`test/tables.test.ts`](../test/tables.test.ts).
  - `thunk_share`: closures that share one value, called on threads in [`test/concurrency.test.ts`](../test/concurrency.test.ts).

Every fixture in either list is compiled with no warning, and is in the origin, `--debug` and `--report` tests.

---

## 4. Waits and Counts

Which checks a change needs, and the rules of a run, are in [`AGENTS.md`](../AGENTS.md). The tools help keep them:

1. **A wait is named**: `conformance.ts` prints `WAITED <seconds> s: <what>` for every run or Lisp call that ended at its limit, and `test.sh` adds them up and prints the 20 longest. A case no lane finishes is bounded in the core (`# conformance: nat-max <N> [<def> ...]`, `u32-max`), not waited for.
2. **Nothing is hidden in a total**: `test.sh` adds up the `summary` lines with `equal`, `differ`, `not run`, `limit` and `not a character` each on its own.
3. **A stopped run leaves nothing**: on `SIGINT` or `SIGTERM`, `conformance.ts` stops its children, says where its time went, and removes its temporary directory and its `_conform_*` drivers beside the core.

---

## 5. Adding a Pass or a Feature

1. **A white-box test**: `test/pass-<name>.test.ts` (or `test/<name>.test.ts`) builds small IR, checks the rewritten IR and the `--report` lines, and runs `validate()` on the result.
2. **A fixture**: `test/fixtures/<name>.bend`, in `test.sh`'s `FIXTURES`, or in `NON_CONFORM_FIXTURES` with the reason in the comment above it. Being on disk puts it in the no-warning, origin, `--debug` and `--report` tests.
3. **Shape and cost**: what the emitted def must look like (read with `test/def-text.ts`), and any allocation or stack bound, in the pass's test file or `emit-cl.test.ts`.
4. **A template**: where the pass makes twins or meets loops, records, strings or sums, a template in [`test/templates.ts`](../test/templates.ts) or more settings for one, and a few of its variants in `FIXED` of [`test/variants.ts`](../test/variants.ts).
5. **While changing it**, `tools/check-pass.sh <pass> [<fixture> ...]`; **before committing**, the checks `AGENTS.md` names for the change.
