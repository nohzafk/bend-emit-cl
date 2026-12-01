# The checks before every parameter is a value

The change these checks prepared is in place: the emitter evaluates arguments by value by default, and the switches described here no longer exist.

`docs/eval-timing-review.md` names six things to check before the emitter stops delaying
arguments. This is what each check found. The emitter under test made no parameter lazy, so it
made no thunk: a switch when the checks ran (`BEND_EMIT_ALL_STRICT=1`), and the default the
emitter has. The rules for `Bool.and`, `Bool.or`, `Bool.pick` and the first operand of
`Nat.sub`, `Nat.mul`, `Nat.min` are as they were. `BEND_EMIT_BY_NEED=1` gives the emission
the checks compare with, in which a parameter not read on every path is lazy.

Bend 2.0.40, SBCL 2.6.10, Apple M3 Max. "The image" is the host project's 81 modules.

## Result

| # | Check | Result |
|---|---|---|
| 1 | the 73 cases of `lazy.bend` that differ from `bend` printing a value | all 73 are the `Nat` cap; `bend` with an `IO` main meets a limit on each of them too |
| 2 | why the wire workload is 1.5 times slower | work that was skipped is now done: four arguments read only on an error path |
| 3 | erased arguments are gone before anything is computed | they are |
| 4 | BendHub's pure packages | every unit ends in the class it had; nothing is run, so values are not compared |
| 5 | no def stops being a loop; deep rounds | none stops; 10 million rounds pass |
| 6 | the host's Lisp passes no thunk in | it cannot: its build refuses hand-written Lisp that makes one |

One finding goes past the list (section "What check 2 shows of the image"): a def that
returns early by passing its own recursion to a helper walks its whole input once the
helper's argument is computed where written. The image has 54 such defs.

## 1. `lazy.bend`

Each of the fixture's conformance cases was run three ways: `bend` on a main that returns
the value (the checker normalizes it, by need, no `Nat` cap), `bend` on a main that prints
it from `IO` (compiled), and the Lisp. 630 cases of 42 defs; three defs have a parameter or
result the script does not write.

- The Lisp and the `IO` main agree on 628 cases: the same value, or both the `Nat` cap.
- In 73 cases the value main returns and the Lisp does not. The Lisp signals the `Nat` cap
  in all 73. The `IO` main signals it in 72; in one (`self_read(255n, 65535n)`) `bend`'s
  runner overflows its stack first.
- `zero_first(0n)` returns `0` from the Lisp and signals from the `IO` main: the Lisp still
  tests the first operand of `Nat.sub`, `Nat.mul` and `Nat.min` before it computes the second.

So no case differs for a reason other than a limit.

## 2. The wire workload

The image's bench, the emitter as it is against the emitter with the variable: 30 rows, the
answers equal, the median of the time ratios 0.99. The two wire rows are the slowest:
0.55 → 0.85 ms and 1.0 → 1.85 MB for 9,212 events.

On the emitter as it is, the wire run makes 68 thunks and forces none. They come from four
places, each an argument that only an error reads:

```
choice_error(choices_differ(es), choice_raws(es))
conflict_error(Bool.not(consistent(field_vals(es, i, f))), i, f, field_raws(es, i, f), rest)
insert.put(Nat.is_le(x, h), x, h, t, insert(t, x))
a fourth that passes tool_raws(es, i)
```

`choice_raws` walks every event to list the raw chunks an error message would quote. With
every argument computed where written it runs on every reply. Bend's own compiled program
does the same. It is no fault of the emitter under the variable.

## What check 2 shows of the image

Bend has no conditional but `match`, so a choice between a value and a longer computation
is written as a helper def that matches on a `Bool`:

```
def find(n, hs):
  ...
  find.pick(String.eq(n, m), Helper{m, d, b}, find(n, t))
```

As the emitter is, `find(n, t)` is a thunk that `find.pick` forces only when the name is
not the one. With the variable, `find` calls itself for the whole list first (as a loop with
its frames on the heap) and then applies `find.pick` to each element on the way back. The
value is the same; a search that ended at the first hit now walks the list.

- 54 defs of the image have their own recursion inside a thunk today.
- 50 of them become loops with frames on the heap; none recurses deeper on the stack than
  the structure it walks.
- Of the 503 places the image's Lisp makes a thunk, 248 pass it to a def small enough to be
  declared inline, 147 to a def that is not, 67 to a loop's own next round and 41 to the
  def itself.

The review's licence covers the remedy: put the helper's body at the call, and the argument
at the one place the body reads it. `find` is then a loop that makes neither thunks nor
frames. `src/pass/merge.ts` already does this for a jump between the defs of one loop.

## After the remedy (`src/pass/sink.ts`)

The pass is in: a small def's body takes the place of a call that passes a computed argument
to a parameter the def does not read on every path, the argument where the body reads it
(docs/techniques.md, "A Small Def's Body At Its Call"). The image again, four ways:

| | thunk places | defs that are loops | wire, 9,212 events | toml parse |
|---|---:|---:|---|---|
| as it was | 416 | 455 | 0.55 ms, 1.00 MB | 10.11 ms, 50.7 MB |
| as it was, with the variable | 0 | 505 | 0.85 ms, 1.85 MB | 9.06 ms, 45.3 MB |
| with the pass | 270 | 516 | 0.56 ms, 1.00 MB | 9.62 ms, 46.5 MB |
| with the pass and the variable | 0 | 516 | 0.61 ms, 1.10 MB | 8.59 ms, 44.5 MB |

- With the pass, no def stops being a loop, with or without the variable.
- Three of the wire run's four places are gone. The fourth, the argument `tool_raws(es, i)`,
  is passed to a def too heavy to put at the call; with the variable it is computed on every
  reply, which is the 0.05 ms left.
- Of the defs whose own recursion was inside a thunk, four were left with the pass as it
  first was: regex's `required` and `required_prefix`, and `merge_node` and `find_node` of
  the host's cover core. Each walks a tree: `join(go(left), go(right))`, where `join` need
  not read the second. The first call is an argument every path of `join` reads, and the pass
  left such a call of `join` as it was. It takes the body of `join` now, the first call bound
  ahead of it, and the loop pass makes a call bound to a name a frame whose continuation is
  the rest of the round (docs/techniques.md, "The Machine Loop Pass"): the four keep a frame
  for the first branch and go round for the second, with the variable and without. What is
  left of recursion under a delay in the image is under a function value the source writes
  (eight defs), which the variable does not touch.
- With the pass and the variable against the pass alone, the bench's 30 rows have equal
  answers and median 0.98. The wire rows are 1.07 and 1.09; one regex row of 4 ms is 1.12 in
  this run and its neighbours 0.93 to 1.06.
- The times are one run each; the toml row moves by 5% between runs of one emitter.

## 3. Erased positions

A def with an erased parameter, a type parameter and an erased `let`, each given
`pow2(60n)`: the emitted body holds none of the three, with and without the variable, and
returns the 7 that `bend` prints from an `IO` main. `src/lower/to-values.ts` drops them when
it makes the value phase (`fun_live`, `ctr_live`, `let_live`).

## 4. BendHub

`tools/hub/hub-sweep.py` with the variable: 573 units of 146 packages, each in the class it had
without it (548 clean, 1 style warning, 3 refused by the emitter as documented, 21 that
`bend` rejects). The Lisp is 0.1% smaller; 8,536 places that made a thunk make none.

The sweep compiles and loads; it runs nothing. Whether a package meets a limit it did not
meet before is not known.

## 5. Loops and deep rounds

- The report of the image: every def that a loop pass applied to still has it, itself or
  through a twin. One exception: `Int.show.go` gains a twin that takes its pair apart, and
  the twin does not get the string buffer the def had.
- 5 defs read as "no longer a loop" in `defs.tsv`. Each is the entry of a new twin: it runs
  one round and calls the twin, which is the loop.
- The host's list of defs that walk a string by a cursor fails on one line: regex's `run` is
  such an entry and makes one slice a call. The line has to name the twin.
- `round_x`, `round_y`, `round_w`, `round_z`, `round_j`, `round_v`, `round_of_fields`,
  `tail_acc` and `late_k` at 1 million and 10 million rounds, default stack and heap: the
  same values with and without the variable.

## 6. The host

`harness/gen/build.sh` of the host project refuses hand-written Lisp that calls
`make-bthunk` or `bforce`, or a def by its own `$` name. The host reaches the image through
public entries, which take values.

## Not established

- Values of the hub's packages under the variable (nothing runs them).
- How much time the 54 defs cost on the host's real inputs: the bench has one workload that
  reaches them.
- Why `Int.show.go`'s twin does not get the buffer.
