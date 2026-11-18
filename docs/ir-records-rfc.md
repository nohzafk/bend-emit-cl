# RFC — A typed IR for bend-emit-cl, sketched on the records pass

- Status: Draft; steps 1, 3 and 4 of the rollout are built on branch `records-pass` (section 7)
- Author: Claude, with Randall
- Decider: Randall. No decision date is set.
- Code references: `src/emit-cl.ts` at commit `c39c478`.

Decided before this RFC: the IR is a typed tree in TypeScript, and its printed form is
s-expressions. Lisp does not read it yet. This RFC is about what the IR holds and how the
first pass uses it.

## 1) Problem

### Small records stay on the heap

The hash benchmark (`tools/hash-bench` in host-app, branch `hash-bench`) compares
`bend-kit-hash` 0.3.0.4 as native Bend and as emitted Lisp. Six of eight ops are 5 to 255
times slower as Lisp. Four of the six allocate per input byte:

| op | emitted Lisp | native Bend | allocated per call |
|---|---:|---:|---:|
| fnv1a64 | 232.05 ms | 42.67 ms | 2147.5 MB |
| siphash13 | 164.00 ms | 4.96 ms | 1442.9 MB |
| xxh64 | 69.48 ms | 6.86 ms | 704.6 MB |
| xxh32 | 17.07 ms | 2.16 ms | 201.3 MB |

The input is 16,777,213 bytes. The types are `W64{hi: U32, lo: U32}`, `V4` (four U32),
`V64` (four W64) and `S4` (four W64). Each is `is Data` and has one constructor. The
emitter makes each a `defstruct`, and each operation makes a new one.

`fnv64.byte` makes four `w64` structs per byte: the xor result, the prime
`(make-w64 256 435)`, the result of `mul32.of`, and the result of `W64.mul.of`. Four
structs of 32 bytes are the 128 bytes per byte that the table shows.

### No pass looks at these records

`--report` on the hash core prints 145 lines. `pairs` applied 90 times. Two lines name
`W64`, and no line names `V4`, `V64` or `S4`. A def gets a report line only when it has
the shape a pass looks for. So the records are not a declined candidate: no pass has
them as a candidate.

- `pairCl` takes apart pairs only (`tuple`).
- `reuseCl` fills in `is Type` records only.
- `rebuildCl` only replaces a record made again from its own fields.

### A hand test: values remove the allocation, not the whole gap

[`ir-records-w64-values.lisp`](ir-records-w64-values.lisp) runs FNV-1a 64 over 16,777,213 bytes in
three forms. The struct form is the emitted defs, copied. The values form is the same
arithmetic and the same inlining, with every `W64` as two U32 values. SBCL 2.6.10, M3 Max,
fastest of 7 calls:

| form | time | allocated |
|---|---:|---:|
| `W64` as a struct (as emitted) | 202.91 ms | 2,147,483,648 bytes |
| `W64` as two values | 71.80 ms | 0 bytes |
| one `(unsigned-byte 64)` | 18.87 ms | 0 bytes |

All three give the same hash. The driver loop is not the emitted loop, so compare the rows
with each other, not with the benchmark table.

### How a pass gets its facts today

The checked Bend terms have every type. `cl_def` writes Lisp text, and the passes read
that text back (`sx_parse`). Type facts cross in two ways:

- **Declarations in the text.** `cl_def` writes `(declaim (ftype …))`. `pairCl` parses it
  back to find a `tuple` parameter or result (`emit-cl.ts:5534` and below).
- **Side tables, keyed by Lisp name.** Each pass has its own:

| table | line | holds | used by |
|---|---:|---|---|
| `PAIR_PARTS` | 646, filled at 2362 | the Lisp types of a pair's components, per def | `pairCl` |
| `rebuildCtors()` | 4208 | each constructor's `make-X` and reader names | `rebuildCl` |
| `ReuseType` | 6320 | each `is Type` record's struct and slots | `reuseCl` |
| `LAZY`, `THUNKFREE` | 260, 273 | per parameter: may it hold a thunk | lowering, `--report eager` |
| `<stem>.map.json` | — | Lisp name to Bend def, file and line | backtraces |

A pass knows that a form makes or reads a pair by its name: `make-tuple`, `tuple-fst`,
`tuple-snd`. This is what section S1 of [compiler-improvements.md](compiler-improvements.md) describes.

## 2) Goals / non-goals

Goals:

- **G1.** A value of a product type stays in its leaves where the code only reads it
  apart. A product type is a pair or a record with one constructor. The leaves of `W64`
  are two U32; the leaves of `V64` and `S4` are eight U32.
- **G2.** One structure holds the facts a pass needs, and prints as s-expressions.
- **G3.** One pass changes at a time. The output of every other pass stays the same, byte
  for byte.

Non-goals:

- Types with more than one constructor.
- `W64` as one 64-bit word. See alternative A4.
- Passes that run in Lisp.
- SSA, a new frontend, or a change to Bend's semantics.
- The design of typed forms for loops, strings and thunks.

## 3) Proposed approach

### 3.1 The IR, first layer: a unit table and a header per def

The bodies stay the Lisp they are today. The IR adds what the text does not hold.

```lisp
(unit bend.hx
  (:types
    (w64 :kind data :make make-w64
         :fields ((hi u32 w64-hi) (lo u32 w64-lo)))
    (v64 :kind data :make make-v64
         :fields ((a w64 v64-a) (b w64 v64-b) (c w64 v64-c) (d w64 v64-d))))

  (def $hash_w64_xor
    (:bend "W64.xor" "hash.bend" 13)
    (:params (_a_0 w64) (_b_0 w64))
    (:ret w64)
    (:inline t)
    (let* ((_ah_0 (w64-hi _a_0))
           (_al_0 (w64-lo _a_0)))
      (let* ((_bh_0 (w64-hi _b_0))
             (_bl_0 (w64-lo _b_0)))
        (make-w64 (logxor _ah_0 _bh_0) (logxor _al_0 _bl_0))))))
```

- **A type** is one of `u32 nat f32 bool char string fn any`, `(list T)`, `(array T)`,
  `(pair A B)`, or a name from `:types`.
- **`:types`** has one entry per emitted record: its kind (`data` or `type`), the name of
  its maker, and each field's type and reader name.
- **A parameter** is `(name type)`, or `(name type :lazy)` when it may hold a thunk.
- **`:bend`** is the def, the file and the line that `<stem>.map.json` holds today.

The records pass reads `:types`, `:params` and `:ret` only. `:lazy`, `:bend` and `:inline`
join the header when a pass reads them.

The header is `PAIR_PARTS` widened, and it replaces the ftype that `pairCl` reads back. `:types` replaces
`rebuildCtors()` and `ReuseType`. Lowering prints the `declaim` lines, the `;; bend:` line
and the `defun` from the header, as `cl_def` does today.

### 3.2 The records pass on it

The pass is the Pair Values Pass ([techniques.md](techniques.md), "Pairs Kept in Values") with
"pair" read as "product type". The rules stay:

- A parameter that the body only reads apart gets a split twin that takes the leaves.
- A result that some end of the body makes gets a value twin that returns the leaves.
- A call uses a twin only where the argument is a record being made there.
- A record that is used whole stays a struct: stored in a field, a list or an array,
  captured by a lambda or a thunk, or passed to the host.
- The original def stays for every other caller.

The pass finds a product type in `:params` and `:ret`. It knows a maker or a reader by a
lookup in `:types`, not by three fixed names. The output for the def above, written by
hand (the names are not decided):

```lisp
(defun $hash_w64_xor$s0s1$mv (_a_0$hi _a_0$lo _b_0$hi _b_0$lo)
  (values (logxor _a_0$hi _b_0$hi) (logxor _a_0$lo _b_0$lo)))
```

### 3.3 The second layer, sketched only: typed forms in bodies

```lisp
(let* ((_ah_0 u32 (field w64 hi _a_0)))
  (make w64 (logxor _ah_0 _bh_0) …))
```

A binding has its type, and `make` and `field` name the record. Lowering turns
`(field w64 hi x)` into `(w64-hi x)`. Each such form can also be a Lisp macro, so the
printed IR can become a Lisp dialect later.

This layer is not proposed now. Every reader of constructor and reader names must learn
the new forms first. `techniques.md` names `sx_strict`, `cheapSx`, `rebuildCl`,
`pairCl` and `reuseCl`; I did not read them. The first pass that needs facts about a local
binding pays for this layer. Section S4 (string cursors across calls) is a candidate.

## 4) Alternatives considered

- **A1. Widen `pairCl`, no IR.** Add records to `PAIR_PARTS` and take the maker and reader
  names from `rebuildCtors()`. It gives the same Lisp as 3.2. It adds one more table of the
  kind section 1 lists. The speed comes from the pass, not from the IR: the proposal and A1
  differ only in where the pass gets its facts.
- **A2. Lowering builds a full IR.** `cl_def`, `cl_func`, `cl_match` and `cl_call` return
  nodes, not text. All facts are in the tree from the start. It rewrites the lowering, so
  it cannot change one pass at a time (G3).
- **A3. Types as Lisp declarations only** (`the`, `declare`). The text stays valid Lisp.
  A declaration names a Lisp type; it cannot say "a record with these fields" without a
  table, so a table is still necessary.
- **A4. `W64` as one 64-bit word.** The fastest row of the hand test. It is not a records
  pass: the emitter must know that `W64.mul` is a 64-bit multiply. The emitter has such
  knowledge only for built-in types (`CL_OPTIMIZED`). It needs its own decision.

**A state to avoid:** two authorities. If one pass writes the IR and the next pass reads
Lisp text, each pass boundary converts between the two. Keep one cut in the pass chain
(`emit-cl.ts:7074`): passes before the cut read the IR, passes after it read Lisp. A pass
moves to the IR when the cut moves past it.

## 5) Trade-offs and open questions

### Answered from the code and from a measurement

- **Q1. A new pass, or `pairCl` widened? Widened, at the same place in the chain.**
  `pairCl` and its helpers are 1,283 lines (`emit-cl.ts:5090-6316` and `pairInline`). Most
  of them do work that does not depend on the number of fields: they follow names through
  scopes, keep the order in which arguments run, make twins up to a limit, turn a loop's
  `psetq` into a call of a twin, and decide which twins are inline. A second pass needs
  the same work again, and the two passes must then agree on one function that returns a
  pair with a record in it (`fnv1a64` returns `(Bytes, W64)`). `rebuildCl` and `unwindCl`
  run before `pairCl` and give it whole values to follow, so the place stays.
- **Q2. How many leaves? Eight is not a problem.**
  [`ir-records-s4-values.lisp`](ir-records-s4-values.lisp) runs one SipHash round
  8,000,000 times and feeds the state back. The struct form is the emitted defs, copied;
  `sip.round` is not inline in either form. SBCL 2.6.10, the M3 Max, fastest of 7 calls,
  the same result from both:

  | `S4` as | time | allocated |
  |---|---:|---:|
  | a struct of four `W64` structs (as emitted) | 364.86 ms | 3,967,950,240 bytes |
  | eight U32 values, in and out of a full call | 56.02 ms | 0 bytes |

  The limit of eight twins per def (`PAIR_VARIANTS`) stays. A call over the limit uses the
  struct, as a pair does today, and `--report` says so.
- **Q3. `is Type` records: the first version leaves them to `reuseCl`.** `reuseCl` runs
  after `pairCl` and fills such a record in place where a function reads its fields at
  the head of its body. A record that `pairCl` took apart has no cell there. `ty_data`
  tells the two kinds apart where `PAIR_PARTS` is filled.

### What the widening changes

The pass assumes "two components" in these places. The counts are from the code:

- **The shape type** `PairSh = null | [PairSh, PairSh]` and its 12 helpers (`sh_meet`,
  `sh_leaves`, `sh_rebuild`, ...): about 55 lines. A shape gets the record it stands for
  and one sub-shape per field.
- **The three fixed names** `make-tuple`, `tuple-fst` and `tuple-snd`: 23 places. Each
  becomes a lookup of the maker or reader in the table.
- **The leaf names** `$f` and `$s`: 39 places, and three loops over `[0, 1]`. A pair keeps
  `$f` and `$s`, so the names of today's twins do not change and the tests that name them
  stay valid.
- **`pairParts`** (`emit-cl.ts:2126`): it accepts `Sigma` with two fields only. It must
  accept each one-constructor `is Data` type that the unit emits as a struct, with the
  maker and reader names that `rebuildCtors()` computes.
- **The test for "returns a pair"**: the ftype says `tuple` (`emit-cl.ts:5597`). It must
  ask the table.

Estimate: 150 to 250 changed lines in `emit-cl.ts`. This is an estimate from the counts
above, not from a trial. On top of that: one fixture with records, a conformance template,
an off switch, and the section in `techniques.md`.

In the hash core, 80 of 300 defs name one of the four records in their ftype, and 35
return one.

The risk is not the size. `pairCl` is the pass with the most rules about scope and order,
and each rule has to hold for n fields. The conformance harness compares every program with
Bend and already runs the pass on, off and shallow; the records pass gets the same three.

### Not decided

- **Q4. The rest of the gap.** Values take fnv1a64 from 203 ms to 72 ms; the 64-bit word
  takes it to 19 ms. What is left is `W64.mul` as 16-bit partial products and a full call
  of `mul32.of`, which the emitter does not declaim inline. A4 is the answer to that, and
  it is a separate decision.
- **Q5. The printed form.** Nothing reads it yet, so it has no version. It needs one when
  Lisp reads it.

What the proposal gives up against A1: the printer of step 2, which brings no speed. Step 1
is `PAIR_PARTS` widened: it holds only what the records pass reads, and A1 needs the same
table.

## 6) Rollout / migration

Each step is one change with its own check.

1. Widen `PAIR_PARTS` into `:types`, `:params` and `:ret`: a record type gets its maker,
   its readers and its field types. Fill it where `cl_def` fills `PAIR_PARTS` today
   (`emit-cl.ts:2362`). `pairCl` still reads pairs only.
   Check: the output is the same, byte for byte, on every fixture and on the hash core.
2. Add a flag that writes the unit as s-expressions.
   Check: SBCL's `read` reads the file.
3. Widen `pairCl` as section 5 lists, with an off switch for records and `--report`
   lines, as the other passes have.
   Check: `test.sh` passes with the conformance harness, the hash benchmark prints the
   same hashes, and `tools/regex-go` in host-app is not slower.
4. Measure the allocated bytes of fnv1a64, xxh32, xxh64 and siphash13, and the times.
   Record what the pass did not remove.
5. Decide if `rebuildCl` and `reuseCl` read `:types` in place of their own tables, and
   if `:lazy` and `:bend` join the header.

## 7) Result of steps 1, 3 and 4

Built on branch `records-pass`: `PAIR_PARTS` holds the kind of each product (`ProdKind`),
and `pairCl` takes an `is Data` record with one constructor apart as it does a pair.
The checks and timings in sections 7 and 8 were taken with two switches,
`BEND_CL_RECORDS=heap` (no record taken apart) and `BEND_CL_RECORDS=nopass` (no record
passed on). The emitter has no `BEND_CL_*` switches now, and these two went with the rest.

Checks:

- With `BEND_CL_RECORDS=heap` the output is the same as before the change, byte for byte,
  on the 25 fixtures and on the hash core.
- `test.sh` passes: the unit tests, the conformance harness on every fixture (the new
  `records.bend` and a new mode `records` among them), and the 24 generated variants.
- The hash benchmark prints the same hash in every lane for every op.
- The regex core (`tools/regex-go` in host-app, its 40 timings, best of two runs each,
  records on against `BEND_CL_RECORDS=heap`): the same results, 37 more defs, the timings
  from 0.80 to 1.04 times, their sum 459.9 ms off and 442.3 ms on.

The hash benchmark (`tools/hash-bench` in host-app), emitted Lisp, fastest of 7 calls,
one run before and one after:

| op | before | after | MB per call before | after |
|---|---:|---:|---:|---:|
| fnv1a64 | 232.05 ms | 72.05 ms | 2147.5 | 134.2 |
| xxh64 | 69.48 ms | 30.61 ms | 704.6 | 234.9 |
| siphash13 | 164.00 ms | 86.66 ms | 1442.9 | 906.0 |
| xxh32 | 17.07 ms | 14.96 ms | 201.3 | 201.3 |

`fnv1a64` is at the time of the hand test of section 1 (71.80 ms). What is left of its gap
to native Bend (40.84 ms) is Q4.

### What the pass did not remove

`--report pairs` on the hash core: 131 twins applied (90 before), 62 lines declined. The
reasons, counted:

| reason | lines |
|---|---:|
| the parameter is used whole, passed to another def | 29 |
| the result: no call takes it apart where it is made | 15 |
| the parameter: no call passes it a record made at the call | 9 |
| the parameter is used whole, put into a pair | 5 |
| the result: no end of the body makes one | 4 |

The first reason is a rule made for pairs. Code takes a pair apart at once, so "passed
on whole" is rare. Code passes a record on: `sip.block` hands `m` to `sip.post`, which
hands it to `W64.xor`, and only `W64.xor` reads the fields. Each def on the way keeps the
struct, so the def before it must make one.

A rule that removes this, built next (section 8):

- **Pass-through.** A parameter, or a name bound to a record being made, may be passed
  whole to a def whose parameter there is taken apart. The call then uses that def's split
  twin and gives it the leaves. The rule must find its own fixed point: a def's parameter
  is taken apart when the defs it is passed to take theirs apart.
- A whole use that stays is correct today: the twin makes the record again at that place.
  So the rule changes how much is allocated, and never the result.

## 8) Result of pass-through

Built on the same branch, in `pairCl`, for records only. A pair used whole stays a `tuple`.

The rules:

- A record parameter may stand whole as an argument that a def of the same file takes
  apart. The call uses that def's split twin and hands on the leaves.
- It may stand whole as a field of a product made where that product is taken apart: as
  such an argument, or at an end of the body. A value twin then returns the field's
  leaves among its values.
- A parameter passed on is taken apart when the parameter it is passed to is. The pass
  starts with every parameter taken apart and drops each one whose use fails, until none
  does.
- A `let*` of a record being made may put it whole into the product its body ends in.
- A loop made of several defs shares its argument slots among them. A slot is taken
  apart only when every value the loop sets it to is a record of that slot's type.

`BEND_CL_RECORDS=nopass` switched these rules off when they were measured; it went with
the other switches.

Checks:

- With `BEND_CL_RECORDS=nopass` the output is that of section 7, byte for byte, on the
  fixtures, the hash core and the regex core. With `heap` it is still that of the emitter
  before records.
- `test.sh` passes, with a new conformance mode `records-nopass` and new defs in
  `records.bend` for each rule and for each case below that stays a struct.
- The hash benchmark prints the same hash in every lane for every op.

The hash benchmark, emitted Lisp, fastest of 7 calls, one run each:

| op | no records | section 7 | passed on | native Bend | MB per call, section 7 | passed on |
|---|---:|---:|---:|---:|---:|---:|
| fnv1a64 | 232.05 ms | 72.05 ms | 65.30 ms | 40.84 ms | 134.2 | 0.0 |
| xxh64 | 69.48 ms | 30.61 ms | 16.51 ms | 6.72 ms | 234.9 | 0.0 |
| siphash13 | 164.00 ms | 86.66 ms | 15.88 ms | 4.85 ms | 906.0 | 0.0 |
| xxh32 | 17.07 ms | 14.96 ms | 4.74 ms | 2.08 ms | 201.3 | 0.0 |

`--report pairs` on the hash core: 173 twins applied (131), 8 lines declined (62). None of
the 8 is a record used whole: six are a result that no caller takes apart or no end
makes, one is a parameter no call passes a record made at the call, one is a pair.

The regex core, its 40 timings, best of three runs each:

| | sum of the 40 |
|---|---:|
| `BEND_CL_RECORDS=heap` | 452.9 ms |
| `BEND_CL_RECORDS=nopass` (section 7) | 437.4 ms |
| passed on | 400.5 ms |

- The same results in all three, 46 more defs than `nopass`.
- Four `hit` rows are 1.2 to 1.8 times faster (39.9 -> 22.3 ms, 58.8 -> 43.8, 16.5 -> 13.0,
  4.1 -> 3.3).
- Three `scanb` rows are 7 to 9 percent slower, the same in each of the three runs
  (12.2 -> 13.3 ms, 12.7 -> 13.8, 13.7 -> 14.6), and one `scan` row 5 percent (19.0 -> 19.9).
  So the requirement of step 4 in section 6, that `tools/regex-go` is not slower, holds
  for the sum and not for these rows.
- A likely cause, not measured: the byte loop `dfab` carries `am`, a record of four
  fields that the loop never changes, and its twin now has 25 parameters where it had 22.
  Taking such a record apart saves no allocation, since it is made once, and gives the
  loop three more values to keep.

What stays a struct:

- A record put into a list, kept in a pair that stays whole, or handed to the host.
- A record passed to a def that keeps it whole, in that def and in each def on the way.
- A record parameter that a loop sets to another of its parameters.

Not decided: whether a record that a loop hands back unchanged is left whole (the `am`
case above).

## 9) References

- [compiler-improvements.md](compiler-improvements.md), sections S1 and S4.
- [techniques.md](techniques.md): "Pairs Kept in Values", "A Record Rebuilt From Its Own
  Fields", "Filling In a Record Instead of Making One".
- [memory-ideas.md](memory-ideas.md): "The cost is the bytes a core allocates, not
  collecting them."
- host-app, branch `hash-bench`, `tools/hash-bench/README.md`: the benchmark table.
- [`ir-records-w64-values.lisp`](ir-records-w64-values.lisp): the hand test of section 1.
- [`ir-records-s4-values.lisp`](ir-records-s4-values.lisp): the hand test of Q2.
