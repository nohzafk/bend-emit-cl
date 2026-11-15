# Handover: emitting bend-kit's regex to Common Lisp

Three pieces of work, in this order. All three are done. The first was a bug. The second adds a feature to the regex package. The third is an improvement to the emitter.

1. ~~**Fix the quadratic `String.get`** in emitted Lisp (§1).~~ Done in `a0a26ea`.
2. ~~**Add `(?i)`** (case-insensitive matching) to bend-kit's regex (§2).~~ Done in the fork `github.com/nohzafk/bend-kit`, branch `regex-fold-case`, `4229e77`.
3. ~~**Emit only the functions a core reaches** (§3).~~ Done in `4d21367`.

## Why this matters

host-app (`the host application`) needs a regex engine for `fold_search`. That tool searches the JSON text of folded session spans; one span can be close to 1 MB. The chosen engine is bend-kit's `regex` package, emitted with this emitter. Of the options, it is the only one that is all of these:

- linear time;
- RE2 syntax;
- pure Bend, so host-app's TypeScript can run the same engine through Bend's JS output.

Today it can't be used: the package has no case-insensitive flag, which `fold_search` offers.

## The package

- **Source:** github.com/paymog/bend-kit, directory `regex/`, last change `fb3e75b` (2026-10-27).
- **On the hub:** `import bend-kit-regex@0.8.0.0/regex.bend as R` resolves with bend 2.0.40, and it pulls in `bend-kit-unicode@0.1.0.0` and `bend-kit-bytes@0.3.3.0`.
- **Size:** `regex.bend` is 2,352 lines. It is a Pike VM with RE2 syntax, leftmost-first, captures, and `\p{..}`. Positions count code points.
- **Laws:** `LAWS.bend` has 135 laws. Every one is a fixed example whose expected spans come from Go's RE2. `PROOF.bend` proves them all by `{==}`. There is no general law.
- **License:** Apache-2.0.
- **This is someone else's public repository.** Whether to send changes upstream is the user's call.

## 1. Quadratic `String.get` (the string-peel entry copies)

**Done in `a0a26ea`.** The runtime's `bstr-span` gives a slice's own string, start and end without copying, and the string-peel entry binds its index and end from it. The 1M-char search takes 0.067 s, 2M chars 0.122 s. `count_pairs` in `test/fixtures/strings.bend` walks a long string with a per-step `String.get`; the test fails if it conses 100 MB or more over 50k chars (it consed about 5 GB before). The other two `bstr->string` sites below run once per call, not per character. `./test.sh`, host-app's `shared.sh`, `run-all.ts` (skipping `turn/cover`) and `./check.sh` pass. The rest of this section is the record of how it was found.

### Measured

Measured on SBCL 2.6.10, Apple M-series, with bend 2.0.40:

| Search | 100k chars | 1M chars |
|---|---|---|
| `R.find` of `fold_unit\|zq` on `"a"*n ++ "za"`, emitted Lisp | 0.92 s | **89 s** |
| the same pattern, native build (`bend t.bend -o t`) | 0.16 s (whole run) | 0.24 s (whole run) |
| `(a*)*b`, emitted Lisp | 0.28 s | 2.8 s |

Ten times the text costs about a hundred times the time, so the emitted Lisp is quadratic. Native Bend is not, so the bug is in the emitter.

### Cause (found with sb-sprof)

The profile was taken on 300k chars. 85% of the samples were in `ALLOCATE-VECTOR-ON-HEAP`, `__bzero`, `_platform_memmove` and `gc_alloc_large`, all under `$REGEX_RUN`.

- **The regex loop allocates a lazy `String.get` at every step.** `regex.bend:1166` `run` walks the text one char at a time (`SCon{c, t}`) and passes `String.get(t, 0n)` as the lookahead char at every step. The emitted `$regex_run` keeps `t` as a `bstr-slice`, an O(1) cursor, and wraps the call in `(make-bthunk (lambda () ($string_get _t_0 0)))`. The thunk is forced on every step.
- **The string-peel pass copies at its entry.** It turns `$string_get` into an index loop, and the entry it emits is:
  ```lisp
  (let* (($0 (bstr->string $0)) ($0_i 0) ($0_len (length (the bend-str $0)))) ...)
  ```
  That entry is emitted at `src/emit-cl.ts:2825`.
- **`bstr->string` of a slice is a copy.** It calls `subseq` on the slice's string from `pos` to `len`, so each call copies the rest of the text. That is O(n) per step, O(n²) in total.

### The fix to look at

The string-peel entry should start its index loop from a slice's own string and position, `(bstr-slice-str s)` and `(bstr-slice-pos s)` to `(bstr-slice-len s)`, instead of copying. A `bstr-cat` is already flattened once by `bstr-norm` and keeps its flat string. Only a slice needs the change.

Check whether other places convert a slice parameter with `bstr->string` in a loop:

- `src/emit-cl.ts:1995` (`k === "String" ? (bstr->string x)`);
- `src/emit-cl.ts:1387` (`f32-read-raw`).

Any such place is the same bug when it runs once per character.

**Invariant to keep:** `bstr-store` copies a slice out when it is stored in a field or a list, so a small slice does not keep a large source alive. The fix must not store a peeled string anywhere it outlives the call.

### Repro

The repro lives in a scratch directory with `regex.bend` beside it. Alternatively, swap the import for the hub one above.

`t.bend`:

```bend
import Base
import ./regex.bend as R

def first(m: Maybe<&2, R.Regex>, s: String) -> Maybe<&2, List<&2, Maybe<&2, R.Span>>>:
  match m:
    case None{}:
      None{}
    case Some{re}:
      R.find(re, s)

def find(pat: String, s: String) -> Maybe<&2, List<&2, Maybe<&2, R.Span>>>:
  first(R.compile(pat), s)

def main() -> IO(Unit):
  IO.print("ok")
```

Emit and time it:

```sh
bun src/emit-cl.ts t.bend out          # out/t.lisp, package bend.t; find is exported as bend-find
sbcl --control-stack-size 64MB --non-interactive \
  --eval '(load (compile-file "out/t.lisp"))' \
  --eval '(let ((s (make-string 1000000 :initial-element #\a))) (setf (char s 999998) #\z) (time (bend.t::bend-find "fold_unit|zq" s)))'
```

`bend.t::find` is `cl:find`, because the emitter renames the Bend function to `bend-find`. Calling the wrong one returns NIL for everything.

Answers from the emitted Lisp match RE2 on these samples:

| Call | Expected |
|---|---|
| `"(a+)(b+)"` on `"xaabbby"` | spans 1–6, 1–3, 3–6 |
| `"a\|ab"` on `"ab"` | 0–1 |
| `"\\bcat\\b"` on `"concat cat"` | 7–10 |
| `"\\p{L}+"` on `"12héllo!"` | 2–7 |
| `"(?i)x"` | `None`, a syntax error today |

### Done when

- The 1M-char search above takes under about 1 s, and doubling the text roughly doubles the time.
- `./test.sh` passes in bend-emit-cl.
- Every core in host-app still emits and agrees with bend. Run these in host-app after the emitter change:
  - `harness/gen/shared.sh`: all cores compile and load in one image, 72 today;
  - `bun harness/gen/run-all.ts`: conformance against bend. It can skip `turn/cover`, which takes 15 minutes and differs where bend is lazy;
  - `./check.sh`.
- A conformance case or test in bend-emit-cl that walks a long string with a per-step `String.get`, so this can't come back.

## 2. `(?i)` in the regex

### What `fold_search` needs

host-app's `fold_search` treats `(?i)` as a prefix only (`packages/context/src/fold-search.ts:56`):

```ts
export const compileQuery = (query: string): RegExp => (query.startsWith("(?i)") ? new RegExp(query.slice(4), "i") : new RegExp(query));
```

Its description (`fold-search.ts:37`) says "a JavaScript regular expression, case-sensitive; start it with (?i) to ignore case". Once the engine is bend-kit's, that sentence changes to its syntax, and host-app's TypeScript `fold_search` should switch too, so both programs answer alike. That switch is a later step in host-app.

### What the package does now

`(?i)`, and every other flag group, is a syntax error, as its README says. The package can't be made case-insensitive from outside. Lowercasing the pattern breaks escapes: `\D` becomes `\d`, `\W` becomes `\w`, `\P{Lu}` becomes `\p{lu}`, and `\B` becomes `\b`. So the flag has to be in the engine: classes and literals match a char or any of its case variants.

### Decisions (settled by the user)

- **Where the changed package lives:** in our fork of bend-kit, `github.com/nohzafk/bend-kit`, cloned at `bend-kit` (`origin` is the fork, `upstream` is paymog's). The change may be offered upstream later. How host-app consumes the fork (a hub import or a copy of `regex.bend`) is not decided yet.
- **How much syntax:** only a leading `(?i)`, one flag for the whole pattern, which is all `fold_search` uses. `(?i)` anywhere else and `(?i:...)` stay syntax errors.
- **Which case folding:** RE2's simple Unicode case folding, as the package follows RE2. The oracle is Go's `regexp`, which the package's laws already use. JavaScript's `i` without `u` differs on a few chars (for example `ſ` and `K`, the Kelvin sign), so host-app's TypeScript `fold_search` has to move to this engine too, or the two disagree on them.
- **Laws:** add fixed examples in the package's style (spans from Go), covering at least:
  - a literal;
  - a class range;
  - a negated class;
  - `\w` and `\p{Lu}` under `(?i)`;
  - a non-ASCII letter.

## 3. Emit only the functions a core reaches

**Done in `4d21367`.** Standalone, reachability is rooted at the entry module's public functions instead of every function of every module it imports; with `--iface` nothing changes. For `t.bend` (the regex test core): 5.2 MB of Lisp becomes 1.8 MB, 13,300 imported functions become 4,145 (nearly all of the rest is `bend-kit-unicode`'s general-category table, which `\p{..}` reaches), SBCL compile and load takes 2.8 s instead of 8.8 s, and peak memory 1.4 GB instead of 3.5 GB. It still exceeds SBCL's default 1 GB heap. All 20,000 cases of the Go comparison give the same answers. The cross-module test checks that `module_user.bend` carries `symbols.bend`'s `step` and `replace` but not `first` or `length`. `./test.sh`, host-app's `shared.sh` and `run-all.ts` (skipping `turn/cover`) pass. The rest of this section is the plan as it was written.

### Today

A standalone emission carries every function of every module it imports. For `t.bend` above:

- the file is 120,929 lines (4.9 MB);
- compiling and loading it in SBCL takes 5 s, and loading the compiled file 0.06 s;
- most of the size is `bend-kit-unicode` (normalisation, grapheme breaks), which the regex barely uses.

### The improvement

Emit a function only if a public function of the entry module reaches it through calls, in a lazy argument or a closure too. The same goes for the types and constructors those functions use. The gain is compile time and file size, not run time.

### Interplay to respect (settled by the user)

- **Prune only in standalone mode.** With `--iface`, each imported module is emitted once, as its own package, for every importer; pruning there would make a module's contents depend on who imports it, so `--iface` packages stay whole.
- **`--base` keeps emitting Base whole (271 functions), as today.** Then `base.lisp` doesn't change when a core starts using another Base function, so other cores aren't recompiled.
- **The conformance run (`test/conformance.ts`) calls a core's public functions.** Pruning must keep every one of those, and what they reach.

### Done when

- `t.bend` emits a much smaller file that gives the same answers.
- `./test.sh` passes.
- host-app's `shared.sh` and conformance run pass as in §1.

## Working rules

- **Commit and push bend-emit-cl first, then bump host-app's pin.** bend-emit-cl is `vendor/bend-emit-cl` in host-app, a git submodule of the private repo `github.com/nohzafk/bend-emit-cl`. Pushing it first lets a clone fetch the pinned commit. On a detached HEAD, push with `git push origin HEAD:main`.
- **Stage files by explicit path.** Never `git add -A`, `.`, `-u` or `commit -a`. Run `git add` and `git commit` as separate commands.
- **Pinned toolchain:** bend 2.0.40, at `$BEND_TOOLCHAINS/bend-2.0.40/bin/bend`, with `BEND_NO_TELEMETRY=1`. SBCL is on PATH.
