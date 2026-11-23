# A sum passed as its tag and fields

Status: design for approval. Nothing is built.

## The shape

Bend has no mutable state, so a state machine is a loop whose state is a value of a sum type: each
round matches on the state and computes the next one, usually in a helper def per state.

```
def runb(+fuel, r: Array<U32> & Sb & U32, ...) -> Maybe<Val>:
  (a, sb, depth) = r
  match sb:
    case BValue{+i, stack}:  runb(f, level.r(depth, value.r(len, stack, run(...))), ...)
    case BAfter{v, +i, stack}: runb(f, (a, after.b(v, i, stack), depth), ...)
    ...
def after.b(v, +i, stack) -> Sb:
  match stack:
    case Nil{}:               BEnd{v, i}
    case Con{OArr{xs}, up}:   BSep{i, OArr{Con{v, xs}}, up}
    ...
```

The emitter already passes the product `(a, sb, depth)` as three values. `sb` itself is a record
made by the helper and taken apart at the head of the next round: one allocation per round that
nothing else ever reads.

Measured on hub json `parse.bytes` (1.36 MB input): 424,019 state records per call, 18.7 of the
35.4 MB allocated. A hand-edited copy of the emitted Lisp that makes none takes 7.87 ms against
9.48 ms.

The shape is not json's: any parser, lexer, protocol decoder or interpreter loop written in Bend
has it.

## The idea

Treat a sum as the products pass (`src/pass/products.ts`) treats a product, with one more word:

- a value of a sum type whose constructors have at most N fields is passed as **1 + N values**: a
  small integer tag, then the fields of the constructor it is, the unused slots filled with a
  constant;
- a def that returns such a value gets a twin that returns those values (`values tag f1 .. fN`); a
  constructor at a return of the twin is a `values` form and allocates nothing;
- a loop parameter of such a type becomes 1 + N loop variables; the `match` on it becomes a `case`
  on the tag whose arms read the slots;
- where the value is needed whole (stored in a constructor, passed to a def with no twin, returned
  from a public function), the record is made there, from the tag and the slots.

Nothing is inlined and no code is duplicated per constructor. The helper defs stay defs; only their
results stop being records.

## Why this and not "jump straight to the arm"

The hand-edited copy inlines every helper into the loop and jumps from each constructor to its
arm's label. That needs the constructor to be visible at the jump, so every helper on the way must
be inlined into the loop: twelve states with their helpers in one function, and the size limits of
inlining decide whether the optimization happens at all. Passing tag and fields works across calls,
which is where the constructors are. Jumping to a known arm can be added afterwards for the
constructors that are visible; it saves one dispatch, not an allocation.

## Rules

1. **Which sums.** A type with at least two constructors, each with at most `SUM.fields` fields
   (proposed 6), no type variable among the field types. A product inside a field stays one slot
   (it is a record there today too).
2. **Which values.** As for products, decided by two fixpoints over the unit:
   - a parameter is split when every use of it in the body is a `match` on it (or passing it on to
     a parameter that is split);
   - a result is split when every return of the def is a constructor of the type, a call of a def
     whose result is split, or a split parameter.
   A def keeps its original; the twin is made on demand, as today, up to the same limit of twins.
3. **Slots.** Slot k holds field k of whichever constructor the tag names. A slot's Lisp type is the
   union of the field types at k; where all constructors agree (the `+i: U32` of ten of the twelve
   states) it stays typed. A read in an arm is `(the T slot)`.
4. **Order of evaluation** is unchanged: the fields are computed where the constructor was.
5. **Making the record after all** happens at the first place that needs the whole value, once. If
   that place is reached on most paths, the split is not applied (the same test products use).
6. **Loops with frames** save the slots a frame's hole reads, as they save other variables.
7. **Report:** a new `--report` pass `sums`: applied with the type and the number of values;
   declined with the reason (a constructor with more than N fields, a use that is no match, …).

## What it costs

- A call that returned one pointer returns up to 7 values; SBCL passes the first few in registers
  and the rest on the stack. For the wide unsigned-word functions of the crypto benchmark that cost
  was visible (32 values); at 5 to 7 it was not, in the products pass.
- More twins: fasl size and compile time. To be measured on the image and the hub sweep.
- Slots of mixed type lose their declared type between rounds.

## What is not known

- Whether the split reaches the hand-edited copy's 16.7 MB and 7.9 ms; the copy also skips the
  dispatch.
- How the cursor pass and record reuse meet a split sum. Reuse fills a record in place; a split
  value has no record to fill, so a def that reuse serves today must not lose it.

## Step 0: the count

A probe on the values-phase IR after the twins are made; a def and its twins count once. "Sum"
leaves out Bool, enums without fields, List and Maybe. A loop is counted when its head matches on a
parameter of a sum type; it is a **state machine** when at least one jump passes a state that was
just made (a constructor, or the result of a call), and a **traversal** when every jump passes a
part of the input.

| Corpus | defs | loops over a sum | state machines | traversals |
|---|---:|---:|---:|---:|
| host-app image, 81 modules | 17,906 | 20 | 8 | 12 |
| hub pure packages, 549 units | 58,104 | 200 | 101 (in 42 units) | 99 |
| bench/text (csv, json, markdown) | 11,313 | 4 | 4 | 0 |

- **Width:** of the hub's 101 state machines, 93 have a widest constructor of at most 4 fields, 1
  has 5 or 6, 7 have 7 or more. A limit of 6 fields covers 94.
- **Constructors:** 49 have two, 43 three or four, 9 five or more.
- **Where the state comes from:** mostly the result of a call (json `runb`: 10 of 10 jumps; cbor,
  utf8, jpeg's Huffman walk, the hub's other `run` loops the same). regex's `dfab` and `dfas` pass a
  constructor written at the jump.
- **Makers:** defs that are no loop and whose every return is a constructor of such a sum or a call
  of another such def: 406 in the image. Each can return its values without a record.
- A traversal gains nothing: its state is a record that exists already.
- List and Maybe loops (145 in the image, 744 in the hub) are left to the passes that have them
  (cells loops, cursors); a Maybe result as two values is a later question.

The probe took a def with a product parameter into account only where a twin already splits it.

## Steps

0. **Count.** Over the image and the hub sweep: loops with a parameter of a sum type that the head
   matches on, by number of constructors and widest constructor; defs whose every return is a
   constructor of a sum. No change to the output.
1. **IR.** A shape for a split sum next to the product shapes (`src/pass/sig.ts`); the validator,
   the dump and the printer (`values`, `case` on the tag).
2. **Results.** Twins that return a sum split; callers that match on the result at once read the
   values.
3. **Loop parameters.** The loop variables and the head's `case`.
4. **Measure and decide the default:** `bench/text`, the image scoreboard, the hub sweep, fasl size
   and compile time; unit tests per rule with mutants; the 73 cores against Bend.

Each step is committed with its tests; 2 and 3 go to review together.

## Result

The pass is on by default. It needs no new IR node: the tag is a `U32`, the match on it is a numeric
`Match`, and `Values` and `BindValues` carry the parts as multiple values. Constructors share field
slots by kind. A twin is made only if it can be made whole, without rebuilding the record at a use
that needs it.

On Apple M3 Max with SBCL 2.6.10, `bench/text` JSON `parse.bytes` went from 7.95 to 7.29 ms and
from 35.4 to 16.8 MB per call. A hand-written version of the JSON loop reached 16.7 MB. JSON
`encode.bytes` went from 6.3 to 4.1 MB, and CSV parse from 21.6 to 20.3 MB, with no change in time
for either. Markdown was unchanged. On an 81-module image, the pass applied to 17 loops and declined
41. The median time ratio across 85 benchmark cells was 1.00; regex allocation was 1.3–3.8% lower,
and the fasl was 0.68% larger.

Not done:

- The match on the tag prints as a chain of comparisons, not a jump table.
- A non-word slot is typed `t` even where every constructor's field there has the same type.
- A loop whose jumps sit in the two sides of a `Bool.pick` call is not seen.
