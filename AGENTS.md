# bend-emit-cl

## A check that is slow is a broken check

A check that takes long is not run, and work whose checks are not run is abandoned. The
time a check takes is a requirement of it, as its correctness is. A check past its budget is
a defect: fix it before anything else is built on it.

### Budgets

Wall time on the development machine (Apple M3 Max), idle.

| Check | Command | Budget |
|---|---|---:|
| One edit to a pass | `tools/check-pass.sh <pass> [<fixture> ...]` | 15 s |
| Unit tests | `bun test ./test` | 2 min |
| Unit tests and fixtures against Bend | `./test.sh` | 10 min |
| The host's cores against Bend | `bun harness/gen/run-all.ts` in host-app | 2 min |
| BendHub packages compile | `bench/hub-sweep.py <dir>` | 5 min |
| Image benchmark, two emitters in turn | `tools/image-bench/bench.sh` in host-app, twice each | 5 min |
| BendHub packages by value | `bench/hub-sweep.py <dir> --run` | hours: only when the user asks |

### Rules

1. **Name the time before the run.** Say what the run should take and give it a hard limit
   of at most twice that. At the limit, stop and report. Do not extend it and do not retry.
2. **Ask before a run of more than 15 minutes**, with the estimate. No run is started that
   may take hours without the user saying so.
3. **Past its budget: find where the time goes, do not wait again.** Log every child
   process of the run (seconds, its limit, exit code) and read the log. The answer is in
   the first minutes; a run made to learn where time goes gets 5 minutes a unit.
4. **Waiting for a timeout verifies nothing.** A case that no lane finishes compares
   nothing, however long it is waited for. Change the input, not the wait: a line
   `# conformance: nat-max <N> [<def> ...]` in the core bounds the Nats the comparison
   draws. Read what a Nat means in the core first: a level or an exponent of 255 is a
   computation of 2^255 steps for every lane.
5. **A count that hides waiting is a warning.** "not run" and "at a limit" cases in a report
   are cases that waited and compared nothing. A core or a unit with many of them is to
   be looked at, not accepted.
6. **Select by a list, not by a substring.** Before a run with a filter, print what the
   filter selects and how many units that is.
7. **Run the checks the change needs, not all of them.**

   | Change | Checks |
   |---|---|
   | Documents | none |
   | `test/`, `bench/` (tools) | unit tests, `./test.sh` |
   | `src/` | unit tests, `./test.sh`, the host's cores, the hub compile sweep |
   | `src/`, where speed or allocation may change | the above and the image benchmark |

   These are the checks of a change as it is to be committed: run them once, on that.
   While a pass is being changed, the check of each edit is `tools/check-pass.sh <pass>`:
   the pass's unit tests and its fixtures against Bend under one limit of 30 s, the
   retries included. A pass with no fixture of its name is given the fixtures that reach
   it (`tools/check-pass.sh inline higher_order`). It passing is not the table's checks
   passing.
8. **A stopped run leaves nothing.** After a run is stopped or times out, look for its
   processes (`pgrep -fl "_conform_|conform-bin|hub-sweep"`) and stop them; other runs'
   processes are left alone.
9. **Time measured on a busy machine is not a measurement.** Read `uptime` first; with a
   load above the cores the run uses, run the checks that compare values and leave the
   ones that compare times.
