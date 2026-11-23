# Where an arena pays: deciding it from types

Status: design adopted; stage 0 (measurement) in progress. Nothing in the compiler has changed yet.

## The problem

`--arena` is one flag for a whole emission. Every public function whose types allow it runs in an
SBCL arena, and its result is copied to the heap afterwards. That is right for some calls and
three to six times slower for others (`bench/text`, fastest of 15 calls, ms):

| op | result | heap | arena |
|---|---|---:|---:|
| csv `parse` | the whole parse tree | 5.60 | 16.85 |
| json `parse.bytes` | a value tree | 7.95 | 20.78 |
| json `unique.keys` | a value tree | 2.34 | 10.51 |
| csv `encode` | one `Bytes` | 7.88 | 8.51 |
| markdown `to_html` | one `String` | 3.99 | 4.15 |

In arena mode about 84% of a csv `parse` is the copy of the result to the heap.

The emitter should use an arena only where it pays, and decide that itself.

## What an arena saves, and what it does not

Measured on SBCL 2.6.10, arm64 (probes of the review that produced this design):

- **Allocating costs the same in both places**, 2–3 ns per object; the arena is 9–22% slower per
  object.
- **A nursery collection costs about 40 ns per object that is live when it runs.** Garbage that dies
  before the nursery fills costs nothing more on the heap.
- So an arena does not save "garbage". It saves the copying of objects that are young and still
  live when a collection runs: a call's long-lived intermediates, and a fresh input.

"Much garbage and a small result" is therefore necessary for an arena to pay, and not sufficient:
whether it pays depends on the state of the heap, which no static analysis sees. The types can say
where an arena *cannot* pay. Whether it pays elsewhere is measured.

## What SBCL permits

- Entering an arena while one is current ends the process. A def is in an arena or not as a whole;
  the outermost one wins.
- `sb-vm:without-arena` switches to the heap and back at about 41 ns per switch, twenty times an
  allocation. Building the result on the heap object by object while the garbage goes to the arena
  is not possible at a useful price. One switch for a final flat buffer is fine, and the runtime
  does that for strings already.
- Every collection scans every arena in use up to its free pointer.
- On arm64 a call that outgrows its arena ends the process.

## What the types prove

- **The result's type closure.** An object whose type is not in the transitive field closure of the
  result type cannot be reached from the result. The IR is typed, and functions and type variables
  are barred already (`src/lower/arena.ts`).
- **Arguments stay where they are.** Bend is pure and by value, so an object points only to older
  objects: no argument points into the arena, and only the result needs copying. The exceptions are
  the emitter's own writes in place: a reused record's `Fill`, an Array update, a string's cached
  flat form.
- **Words do not allocate.** Nat, U32, Char, F32 and Bool are immediates.
- **Totality bounds nothing.** The one sound size fact is: no loop, no recursion, no call of a
  function value and no data-proportional runtime primitive reachable means the call allocates a
  bounded amount.

## The rule

For each candidate def, the first line that holds decides. The lines are what `--report arena`
prints.

| # | Line | Kind |
|---|---|---|
| 1 | declined: a parameter or the result holds a function or a type variable | correctness (as today) |
| 2 | declined: a parameter holds a type that record reuse fills in place | correctness |
| 3 | declined: no loop and no recursion, the call allocates a bounded amount | profit |
| 4 | declined: the result holds a recursive type (a List, a tree); it can be as large as what the call allocates | profit |
| 5 | declined: every allocation in a loop has a type the result can hold | profit |
| 6 | applied; entered when an argument is at least a threshold in size | profit, with a runtime gate |

- Rule 2 lets record reuse stay on under `--arena`; today the flag switches it off for the whole
  unit. Its premise, to be reviewed against every producer of a `Fill` before it is relied on: a
  heap record of a reused type enters an arena call only through an argument.
- A **flat** result (a finite unfolding whose leaves are words, strings or arrays of words) is the
  only kind admitted.
- Correctness rests on rules 1 and 2 and on the copy of the result being complete (checked with
  `*arena-check*`). Rules 3 to 6 may be wrong at the cost of time only.

A wrong decision is not symmetric:

- **Wrongly out:** today's heap behaviour.
- **Wrongly in:** 0.1–1 µs per call, slower allocation, a copy of the result, 64 MB kept per thread
  that runs such a call, whole-arena scans at every collection, and the end of the process if a
  call outgrows its arena.

So the default is out.

## The copy of the result

The EQ table of objects seen is the cost: copying 1,000,000 conses takes 1.8 ms without it and
39 ms with it. A table-free copy of a csv parse tree would still be about 9–10 ms against 5.6 ms
on the heap, so no redesign makes a large result worth an arena; rule 4 refuses it. For a flat
result the copy is a handful of objects and needs no change. The test "is this object in the
arena" stays on every pointer, whatever the types say.

## What was rejected

- **A region or escape analysis** (an inner loop or call in its own arena): SBCL allows no nesting,
  and in the measured parsers the garbage and the result are allocated in the same loop.
- **Result on the heap, temporaries in the arena, per object:** the switch costs 20 allocations.
- **`dynamic-extent`:** correctness would rest on the escape proof, and it breaks tail calls.
  Splitting products is the tool for loop state.
- **Not allocating** (reuse, products, builders, fusion) is better than any arena wherever it
  applies: it is the only thing that lowers the time of the fastest call.

## Stages

0. **Measure; no compiler change.**
   - A steady-state benchmark: many rounds of prepare and call timed as a whole, with total GC
     time, on the heap and in an arena.
   - The same with record reuse equal in both modes (today's json `encode.bytes` row in arena mode
     measures reuse switched off: 6.3 MB on the heap, 39.4 MB in the arena).
   - A larger nursery (`bytes-consed-between-gcs`) as a third lane.
   - A census of the host's public entries: bytes allocated per call, and the class of the result.
   - Stop here if no arena lane wins in steady state, or a larger nursery matches it.
1. `--arena=auto` with rules 1 to 5 and `--report arena`; reuse stays on by rule 2.
2. The runtime size gate of rule 6, and counters per entry (bytes in the arena, bytes copied).
3. On evidence only: recursive results (a forwarding copy), inner defs through `without-arena`.

## What would overturn this

- The arena loses in steady state on csv `encode` and markdown: there is no niche.
- A larger nursery matches the arena: the knob replaces the feature.
- A host entry with a recursive but small result and megabytes of garbage per call: stage 3 comes
  first.
- A `Fill` that writes a heap record not reached through an argument: rule 2 is unsound.

## Stage 0 results

Not measured yet.
