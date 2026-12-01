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
| Style of the TypeScript | `bun tools/check-style.ts` | 1 s |
| Unit tests | `bun test/unit.ts` | 45 s |
| Unit tests and fixtures against Bend | `./test.sh` | 10 min |
| The host's cores against Bend | `bun harness/gen/run-all.ts` in host-app | 2 min |
| BendHub packages compile | `tools/hub/hub-sweep.py <dir>` | 5 min |
| Image benchmark, two emitters in turn | `bench/image/bench.sh` in host-app, twice each | 5 min |
| BendHub packages by value | `tools/hub/hub-sweep.py <dir> --run` | hours: only when the user asks |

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

## Code style

The code here, emitted or written, is read and changed mostly by agents: they find a thing
with a search, read the lines the search gave, and change them. The style serves that
reader. A rule that only pleases the eye at 80 columns is not kept.

### The principle

1. **One search finds one whole thing.** What a reader searches for (a definition's name, a
   call, a message) is on one line with what belongs to it: a definition with its whole
   signature, a call with all its arguments, a message with all its words.
2. **A line breaks for structure, never for width.** There is no line length limit. A line
   ends where a binding, a branch, a clause or a statement ends.
3. **Indentation is fixed.** A nested line is two columns in from the line that opens it.
   No column depends on the length of a name or an argument: aligned text costs tokens and
   makes one edit touch its neighbours.
4. **A line stays under 2,000 bytes.** The tools that read a file show no more of one line.
   A line that would be longer is a sign of a list that wants one item per line.
5. **No path of one machine** in anything written out: a module's id or a path relative to
   the repository.
6. **A message is never split.** The text of an error, a report line or a log line is one
   string literal on one line, so the text a user pastes is found by searching for it.

### The emitted Lisp

The layout is made in one place, `src/codegen/print-layout.ts`, after the rewrites of
`src/codegen/tidy.ts`; nothing else decides where a line of a def ends.

- A def is one `defbend` form. Its header is one line: the name with its options, every
  parameter with its type, the result type.
- The header says where the def is from: `(:from "<bend name>" "<module id>:<line>")`,
  `:entry` on a public entry, and on a def a pass made
  `(:twin <the def it was made from> "<what was done>")`. There is no comment line before
  a def.
- A form with no block form in it (`let`, `if`, `cond`, `case`, `lambda`,
  `multiple-value-bind`, `progn`, a loop form) is one line, however long. A call is
  never broken inside.
- A block form is one line when no part of it holds a block form and it has at most one
  binding and at most two clauses. Otherwise it has one binding, one branch, one clause and
  one body form per line.
- Bindings stand four columns in from their `let`, the body two.
- No closing parenthesis is on a line of its own. One blank line is between two defs.
- A loop is one of `tail-loop`, `collect-loop`, `buffer-loop`, `frame-loop`; a
  two-way choice is `if`, not `cond`; one binding is `let`, not `let*`.
- A tool that reads emitted text reads forms (`src/codegen/def-text.ts`), not lines: it
  does not depend on where a line ends.

### The TypeScript

The formatter settles indentation and where a statement breaks (`biome.json`: two columns, double quotes, semicolons, a line width of 320, the largest it takes; its linter and its import sorter are off). `bun tools/check-style.ts` runs it and then checks what it does not hold; `--write` rewrites the files first. `./test.sh` runs the check before anything else.

- A definition's head is one line: `function`, or `const name = (...) =>`, with every parameter and the result type. A function that returns a function is a `function` whose body returns the arrow: the formatter breaks the head of `(a) => (b) => {`.
- An `import` and an `export ... from` is one line.
- The text of an error, a report line or a log line is one string or one template literal, not put together with `+` across lines. The check does not see this one.
- A table of names that reads several to a line keeps that under `// biome-ignore format: <why>`. Nothing else is exempt from the formatter.

The commit that gave every file this layout is named in `.git-blame-ignore-revs`. A branch from before it runs `bun tools/check-style.ts --write` on its own files, as a commit of its own, and is merged after.
