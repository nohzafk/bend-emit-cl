# Memory ideas from Goose and Jai, tried on bend-emit-cl

This note records what happened when two outside ideas about memory were applied to the
Lisp that bend-emit-cl emits:

- **Jai's temporary storage:** a bump allocator that is reset all at once.
- **Goose:** data stacks, flat values and building values in place.

For each idea it gives the idea, what Bend allows, what was measured, and what was kept.
How each kept change works is described in `techniques.md`.

Measurements: SBCL 2.6.9 on an ARM64 Mac. Unless a row says otherwise, the test cores are three
packages from the BendHub:

- `bend-kit-json` 0.7.2.0, round trip of 1 MB of session JSON;
- `bend-kit-markdown` 0.1.0.0, 300 KB of docs to HTML;
- `bend-kit-csv` 0.3.0.0, round trip of 1.4 MB.

Scripts: `/tmp/arena2/bench.lisp` and `/tmp/wj/bench.lisp` time a core,
`/tmp/dx/census.lisp` and `/tmp/wj/census-t.lisp` count its allocation by kind. They are
outside the repository and may be gone.

## The one finding that decides most of the rest

**The cost is the bytes a core allocates, not collecting them.**
- Time follows the number of bytes written. GC was 4–5% of the regex core's time, and up to
  47% only for markdown, which keeps a lot alive during a call.
- So a scheme that only frees memory differently (an arena, the stack) saves the GC share.
  A change that allocates fewer bytes saves on every run.
- Most of the speed came from the second kind: changes that stop allocating.

## What Bend's types allow

Every idea below needs to know who else holds a value. Bend 2 gives that in its types:

| Kind | Rule | What it allows |
|---|---|---|
| `is Type` | never copied; the checker rejects a second use, and a `Data` value cannot hold one | fill in a value in place once the function has taken it apart |
| `Array` | used linearly | update in place (the emitter already does) |
| `is Data` | may be shared; a `+` parameter is used twice | nothing in place; a subtree can have several parents |
| A value in a constructor not yet returned | no one else has seen it | write into it in place, whatever its kind |

`@unsafe` defs break the `is Type` rule, so the reuse pass switches off in a core that has
one.

## Jai's temporary storage: arenas (`--arena`)

**The idea:** allocate a call's temporary data in a region and free the whole region at once.
Jai resets its temporary storage once per frame. Here the "frame" is one call of a public
function, and the region is an SBCL arena (`sb-vm:new-arena`).

**What was measured:**

| Test | Heap | Arena | Note |
|---|---|---|---|
| regex core, 1M chars | — | 0–14% faster | GC was ~5% of the time |
| markdown, one 300 KB document | 317 ms | 171 ms | GC was 148 ms; needed a 2.5 GB arena |
| markdown, 74 × 4 KB | 189 ms | 137 ms | |
| csv, one file / 400 small | 265 / 187 ms | 211 / 180 ms | |
| json, one array / 224 lines | 93 / 95 ms | 88 / 91 ms | |
| host-app's 72 cores, session load | — | 25% slower | 1949 of 1957 functions eligible, 71/71 conform |

**What it showed:**
- The gain was close to the GC time in every row. A larger nursery did not get the same gain;
  a 4 MB nursery made the heavy regex cases 2.5 times slower.
- Small calls that keep little alive gain little or lose. That is the case for host-app's cores,
  where taking and returning an arena costs more than the GC it saves.

**Hazards found:**
- **Copying the result out:** one copy per reference grows exponentially on a value that reuses
  a subtree. Fixed with a table from each arena object to its copy.
- **Errors:** a condition signalled during the call, and anything a `handler-bind` handler or
  the debugger makes, lives in the arena. The host must not hold such a thing past
  `arena-reclaim`.
- **The pointer checker:** `sb-vm:c-find-heap->arena` sees nothing once an arena is rewound,
  so every "no pointers into the arena" result taken after a rewind was no evidence. The check
  now runs before the rewind (`*arena-check*`).
- **Fatal on ARM64:** running out of an arena ends the process, and so does nesting
  `with-arena` on the arena already current.
- **Caches:** writes that cache a value (`bstr-flatten` caching into a heap rope) can leave a
  heap object pointing into an arena.

**Status:** merged as the opt-in flag `--arena`, not used for host-app. `*arena-check*`
hangs in host-app's multithreaded harness; the cause is unknown.

## Stack allocation (`dynamic-extent`)

**The idea:** let SBCL put an object on the stack when it dies before its function returns.

**What was measured:** delayed values (thunks) were most of the allocation: csv 75%,
json 47%, markdown 29%.
- 29% of csv's and 51% of json's thunks are carried from one round of a loop to the next, so
  they outlive the frame.
- A stack object in a tail call keeps the frame alive. The call is then no longer a tail call,
  and long loops overflow.

**Status:** not built. The largest source of thunks was `Bool.pick`, and making it an `if`
removed them outright: csv, json and markdown 9–24% faster. After that, computing cheap
arguments before the call removed most of the rest (csv 40–47% less allocation).

## Goose

Goose has no general heap. The compiler assigns values to data stacks, stores nested data
inline as one block, links nodes by narrow relative offsets, and builds a result in the
memory its caller provides (destination passing, DPS).

**Why the whole model does not carry over:**
- **One owner per value:** inline layout needs it. Bend's `is Data` values share subtrees, and
  inlining a shared subtree means copying it for every parent.
- **Lifetimes proved by the compiler:** Goose rejects programs where they cannot be proved.
  Bend has no such check, and its delayed values can outlive the function that made them.
- **Raw memory:** Goose compiles to C. The emitter makes Lisp objects that SBCL's GC manages.
  Narrow offsets would turn each field read into an array read plus a decode. Passing a subtree
  would mean passing (buffer, offset), which is the kind of pair the emitter works to avoid.
- **Links do not cross buffers:** inside one buffer, two parents can link to the same child, so
  a shared `is Data` subtree need not be copied there. A 32-bit offset cannot reach into another
  buffer, though, so a value built in another call's buffer must be copied in.
- **A buffer lives as long as anything in it:** the GC frees a buffer whole or not at all, so
  one small value still reachable keeps the whole buffer alive. Delayed values and results
  that leave a call make that the usual case.
- **Little to gain here:** after the `Bool.pick` change, the packages' own data types were
  csv 0.3%, json 20% (one type, `W`) and markdown 0.6% of what they allocated. A flat layout
  can act only on that share.

**The parts that did carry over:**

| Goose idea | In the emitter | Effect | Status |
|---|---|---|---|
| Build in the caller's memory (DPS) | `reuseCl`: an `is Type` record taken apart is filled in, not remade | json 289 → 148 MB per round trip | merged |
| Build in place | `buildCl`: a loop that adds characters at the front writes into a buffer | json 148 → 76 MB; `to_string` + flatten 15.6 → 1.9 ms | merged |
| Values without a box | pairs passed and returned as two values (`pairCl`) | Bytes path: 3 pairs per byte → 0 | merged |
| Values without a box, nested | `A & B & C` as three values | json 76 → 44 MB in a hand-made test | in progress |
| Build into the destination for recursion | a constructor built before its recursive field, filled in by a loop (tail recursion modulo cons) | unknown: being measured | measuring |
| Flat layout for `is Type` trees | e.g. json's `Val` in a `U32` array | not tried | open |
| Compact strings | 1 byte per ASCII character instead of 4 | not tried | open |

Markdown's strings were not a layout problem. Two runtime functions copied the same text again
and again: the rest of the input on each store, and the output so far each time its first
character was read. Removing those copies took markdown from 2354 to 596 MB and 294–302 to
112 ms on the large document.

## What to remember

- **Measure the bytes by kind before choosing an idea.** Each time, the count by kind showed
  something other than what the idea assumed. The thunks came from `Bool.pick`, json's bytes
  came from tuples and one record, and markdown's came from copied strings.
- **Freeing memory differently saves only GC time.** It pays when a call keeps a lot alive,
  and costs when calls are small.
- **Bend's kinds are the ownership information the Goose ideas need.** `is Type`, linear
  `Array`, and a constructor not yet returned are safe places to write in place. `is Data` is
  not.
- **Every rewrite that writes in place found a bug that the tests did not:**
  - a shortcut binding two equal `let`s once made two records, and two arrays, one object;
  - copying a shared tree out of the arena once per reference grew exponentially;
  - the string buffer's join kept a whole large source string alive.

  Each was found by an independent review.
