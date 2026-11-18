# Regex speed: what is still open

Measured causes of the remaining gap to cl-ppcre. §1 and §3 are fixed; §2 and §4 are open. `handover-regex.md` holds the finished work (§1 to §3).

## Where things stand

- **Emitter:** `main` at `73ccf75`.
- **Regex:** branch `regex-fold-case` of the bend-kit fork at `94cbe3e`, worktree `bend-kit/.worktrees/regex-fold-case`.
- **Test core:** a `t.bend` that imports `regex.bend` and exposes `find` and `is_match` on `String` and on `Bytes`.
- **Corpus:** 1M characters of host-app session JSON. Times are milliseconds for one `find`, pattern compile included.

Emitter `5a6c59a` against `73ccf75` (the §1 fix), one run, best of 3. The cl-ppcre column is from an earlier run.

| pattern | String before → after | Bytes before → after | cl-ppcre |
|---|---|---|---|
| `zqxjv_nomatch` | 5.7 → 4.9 | 2.5 → 1.9 | 7.6 |
| `fold_unitx\|zq9q\|qqq7` | 6.8 → 5.9 | 8.2 → 5.4 | 15.0 |
| `\bfoo\d+bar\b` | 5.8 → 5.4 | 7.6 → 6.1 | 9.0 |
| `[A-Z]{3}\d{5}[a-z]{4}` | 10.3 → 7.9 | 13.1 → 9.3 | 7.7 |
| `(?i)\w+@\w+\.zz` | 17.6 → 12.4 | 3.4 → 2.4 | 10.2 |
| `\p{Lu}{4}\d{4}` | 7.2 → 5.5 | 8.9 → 6.4 | 7.7 (wrong answer: no `\p{..}` support) |
| `"tool_use_id":"toolu_[0-9]{3}x` | 6.4 → 5.4 | 4.7 → 2.9 | 7.8 |

Runs on a busy machine drifted 10–20%. Compare only numbers from one run.

## 1. Lazy parameters keep the DFA loop untyped (emitter): fixed in `73ccf75`

**Fixed.** Both parts of the fix below are in the emitter (`docs/techniques.md` §5, items 6 and 7). After it, 17 of `dfas`'s 20 lazy parameters and 15 of `dfab`'s hold only values and are typed; the regex core makes 45 thunks where it made 121 (static count). The table above has the gain. The rest of this section is the analysis as it stood before the fix.

**What happens.** The emitter marks a parameter lazy when some branch of the function doesn't use it. A lazy parameter may hold a delayed value (a thunk), so it gets no type declaration and every use checks for a thunk. In the regex, 19 of the 20 parameters of `dfas`, 19 of 20 of `dfab`, and 4 of 6 of `skip.str` are lazy.

**Why they are lazy.** Two branches don't use them: the branch where `fuel` is 0, and the `Bool.pick` in the end case of `skip.str`. Most of the thunks are made by the call in `exec.at` that enters the DFA.

**Measured gain.** Typing those loops by hand in the emitted Lisp, and forcing their arguments on entry:

- `[A-Z]{3}\d{5}[a-z]{4}`: String 12.7 → 11.2 ms, Bytes 15.5 → 12.5 ms.
- The skip loop on text that can't match: 4.4 → 2.0 ns per character.

**The fix.** A whole-program analysis in the emitter:

1. find the parameters that never receive a thunk from any caller, and type them;
2. at a call site, evaluate an argument right away when it is cheap and can't fail to finish, in place of wrapping it in a thunk.

Every core would gain, not only the regex.

**Rejected route.** Change `regex.bend` so every branch uses every parameter. It is awkward, and it touches the proofs.

## 2. The String literal search is slow (regex)

`lits.find`, the search for a literal every match must contain, takes 5–7 ms on `zqxjv_nomatch` over the corpus. Nobody has looked into why. cl-ppcre does the whole search in 7.6 ms, so this one function is most of our time on a pattern that is one literal.

Start by measuring the loop alone: nanoseconds and bytes allocated per character, and whether the emitter turned it into a loop over an index.

## 3. The String DFA allocates a slice per character (emitter): fixed by peelCl's cursor pass

**Fixed.** The third pass of `peelCl` (`docs/techniques.md`, Two-Pass Loop Register Peeling) does what the fix below describes. Timings on 1M characters show the range of best times across two batches of 15 runs per build:

| pattern | ms, before → after | MB allocated per call, before → after |
|---|---|---|
| `(?i)\w+@\w+\.zz` | 17.4–17.8 → 10.6 | 58.7 → 15.1 |
| `[A-Z]{3}\d{5}[a-z]{4}` | 6.7 → 6.0 | 10.2 → 3.9 |
| `"tool_use_id":"toolu_[0-9]{3}x` | 9.1 → 6.6–6.8 | 47.5 → 32.4 |
| `\bfoo\d+bar\b` | 5.9 → 5.5 | 5.2 → 1.7 |

The rest of this section is the analysis as it stood before the fix, with its figures corrected.

**What happens.** Each step of the String DFA makes a new slice object for the rest of the string: 48 bytes, 49 bytes per character in total on all-uppercase text. Walking a string through slices costs 3.6 ns per character; walking it by index costs 0.75 ns.

**Why the existing pass misses it.** The string-peeling pass turns a loop over a string into a loop over an index only when the string stays inside the loop. In the DFA the string also goes to other calls (`skip.lead`, `str.drop`).

**The fix.** Extend the peeling pass to such loops: keep the index in the loop, and build a slice only at the calls the string escapes to.

**Measured gain.** About 6–8 ms on `(?i)\w+@\w+\.zz` over the corpus, which has 182k DFA steps (see the table above). About 3 ns per character on text where a partial match is in progress at most characters. Inlining the slice constructor alone saved only 0.3 ms.

## 4. A full DFA cache makes the scan about 1,000 times slower (regex)

**What happens.** The DFA keeps at most 1,024 states (8 for a text under 4,096 characters, 64 under 65,536). When a pattern needs more, the scan falls back to the Pike VM from the last idle point, and from then on it pays for both.

**Measured.** `(a|b)*a(a|b){11}c` on random `a`/`b` text allocates 154 KB and takes 20 µs per character: 397 ms for 20k characters, 4 s for 200k. It is still linear. The Pike VM on its own (`[\s\S]*zz_end`, 100k characters) allocates 9.8 KB and takes about 1 µs per character, so the overflow path costs about 15 times more than the Pike VM it falls back to. Nobody has looked into where the extra goes.

**Not a fix.** Running the call in an SBCL arena changes neither time (397 → 407 ms): the cost is writing the bytes, not collecting them.

**Where to start.** Count how often the cache fills and the DFA restarts on this input, and what one restart allocates. RE2 clears a full cache and keeps going, and gives up on the DFA only when it fills too often.

## Seen, not explained

- **What is left after 1 and 3.** With every fix applied by hand, `[A-Z]{3}\d{5}[a-z]{4}` is estimated at 9.5 ms on String and 11 ms on Bytes, against 7.7 ms. That is about 11 ns per DFA step on String and 8 on Bytes. A guess, not measured: the loop reassigns about 22 parameters every step, and the disassembly shows many of them stored on the stack. Check this after 1, because 1 changes the loop.
- **Skip rounds.** Each of the 44.6k rounds on the corpus allocates a closure and a result struct, and `str.drop` then walks again over the characters the skip just passed. Its cost was not separated.
- **Bytes skip** costs 3.6 ns per byte against 2.0 ns per character on String, even with types.

## Tried and dropped

**Jumping to the next occurrence of the literal each time no partial match is in progress.** Built and measured, then removed: the fork is back at `94cbe3e`. It would need a way to switch itself off at run time on text where the literal is frequent.

## Tools

- `sb-sprof` is useless on this Mac: about 90% of samples land in `bzero` whatever the code does. Measure with hand-edited copies of the emitted Lisp, timed in one interleaved run.
- The Go oracle drivers, the benchmark scripts and the case files were in `/tmp` (`/tmp/regexopt`, `/tmp/regexbench`, `/tmp/dfaloop`, `/tmp/dfa`). `/tmp` is temporary storage: check that they still exist before planning on them.
