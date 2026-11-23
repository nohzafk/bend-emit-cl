# A Bend library as a Common Lisp library

Status: design note, nothing built. The worked example is bend-kit's regex.

## Why

The emitter turns a pure Bend package into Common Lisp that SBCL compiles, and that Lisp
is fast: on 1M characters, the emitted regex finds a match in 4.7–14 ms, where cl-ppcre
takes 7–19 ms. It also runs in linear time on patterns where cl-ppcre backtracks for
seconds, and it answers `\p{Lu}` correctly. Many Common Lisp libraries for parsing,
encoding, Unicode and regular expressions get little maintenance. A Bend package comes
with laws proved over its source and a maintainer outside the Lisp world. Emitting it gives
Lisp users a library they did not have to maintain.

What stands between the emitted code and a Lisp user is the interface. This note says what
that interface should be and how to produce it.

## What a Lisp user gets today

Emitting the regex with its imports gives seven packages. Each Bend module becomes one Lisp
package:

| package | source | size |
|---|---|---|
| `bend.runtime` | emitter runtime | 35 KB |
| `bend.base` | Bend's Base | 262 KB |
| `bend.kit.regex.regex` | `regex.bend` | 640 KB |
| `bend.kit.regex.fold` | `fold.bend` (case folding) | 221 KB |
| `bend.hub.0x6c78….tables`, `….unicode` | bend-kit-unicode | 5.0 MB, 23 KB |
| `bend.hub.0x6326….bytes` | bend-kit-bytes | 159 KB |
| `bend.hub.0x4eed….int` | bend-kit-int | 176 KB |

Calling it looks like this (from host-app's check Z1):

```lisp
(let* ((re (bend.kit.regex.regex:bend-compile "(?i)(\\p{Lu}+)k-(\\d+)"))
       (got (and (typep re 'bend.base::bend-some)
                 (bend.kit.regex.regex:bend-find (bend.base::bend-some-value re) text))))
  (and (typep got 'bend.base::bend-some)
       (mapcar (lambda (m)
                 (and (typep m 'bend.base::bend-some)
                      (let ((s (bend.base::bend-some-value m)))
                        (list (bend.kit.regex.regex::span-start s)
                              (bend.kit.regex.regex::span-end s)))))
               (bend.base::bend-some-value got))))
```

What a Lisp user would object to:

- **Too much is exported.** The regex package exports a symbol for every def, internal
  helpers included (`alt-go`, `ar-best-get`, `+csfail+`, …; the file has 1,064 `defun`s),
  so the package doesn't say which functions are the API.
- **Names are the emitter's.** Public functions get a `bend-` prefix where they clash with
  CL (`bend-compile`, `bend-find`). Hub packages are named by a content hash.
- **Bend's types leak through.** `Maybe` is a `bend-some` struct or a `none` struct, the
  result is a list of `Maybe<Span>`, and a span is a struct whose accessors aren't exported.
- **No errors.** A syntax error is `None`, with nothing saying what was wrong. Bend's
  `compile` doesn't report a reason, so a wrapper can't either.
- **Strings work both ways already.** An argument goes through `str-in`, and a returned
  string is flattened to a `simple-array character` at the public boundary.

## The wrapper to generate

A thin layer of ordinary Lisp around the public functions, in a package named by the
library's author. The emitted packages stay as they are, behind it.

### Conversions, by Bend type

| Bend | Lisp argument | Lisp result |
|---|---|---|
| `String` | any `string` (copied once if not simple) | `simple-string` |
| `U32`, `Nat` | `integer`, checked against the range, `type-error` otherwise | `integer` |
| `Bool` | generalised boolean | `t` / `nil` |
| `List<T>` | `list` | `list` |
| `Maybe<T>` as "absent" | `nil` or a value | the value, or `nil`; when `T` can itself be `nil`, two values `(values x present-p)` |
| `Maybe<T>` as "failed" | — | the value, or a signalled condition |
| `Result<T, E>` | — | the value, or a condition carrying `E` |
| a record such as `Span` | — | per function: spread into multiple values, or the struct with exported readers |
| an opaque value such as `Regex` | the object | the object, with a `print-object` method that doesn't dump its fields |

Whether a `Maybe` means "absent" or "failed" is not in the Bend type. It has to come from
the library's author, so the generator needs a small spec per library.

### The spec

One file next to the Bend package lists only what the type checker can't decide:

- which defs are the API, and their Lisp names;
- for each `Maybe` result, absent or failed, and the condition type to signal;
- for each record result, values or struct;
- the package name and nicknames.

The emitter already has every def's Bend type, so it generates the conversions from the
spec. A def not in the spec stays internal.

### The regex, wrapped

```lisp
(defpackage #:bend-regex
  (:use #:cl)
  (:export #:compile-regex #:scan #:matchp #:regex-syntax-error))

(bend-regex:compile-regex "(\\w+)@(\\w+)")   ; => #<REGEX "(\\w+)@(\\w+)">, or signals regex-syntax-error
(bend-regex:scan re "x ab@cd")               ; => 2, 7, #(2 5), #(4 7)   or nil
(bend-regex:matchp re "x ab@cd")             ; => t
```

`scan` returns the same four values as cl-ppcre's `scan` (match start, match end, group
starts, group ends; a group that didn't take part is `nil` in both vectors), so moving
from cl-ppcre is a rename. Two differences remain, and the docs must state both:

- positions count code points of the Lisp string, as cl-ppcre's do, but `:start`/`:end`
  keywords don't exist, because Bend's `find` has no such parameters;
- syntax is RE2's, not Perl's: no backreferences, no lookaround, only a leading `(?i)`.

## Shipping

- **The release is the emitted Lisp**, not the Bend source. A Lisp user must not need bun,
  the emitter or the bend checker. Each release holds the generated `.lisp` files, the
  wrapper and an ASDF system definition.
- **One ASDF system per library**, whose dependencies are the systems of its imports
  (`bend-runtime`, `bend-base`, `bend-unicode`, …), so two libraries that import the same
  hub package share one copy. The hash-named packages get stable names in the process.
- **The version is the Bend package's** (`0.9.0.0` for the regex), plus the emitter commit
  in a header comment of each file.
- **SBCL only.** The runtime uses `sb-ext`, `sb-kernel` and `sb-int` for float bits, float
  traps and NaN tests, and `--arena` uses `sb-vm`. A port to another Lisp would replace
  those few functions; nobody has tried. Compiling the 5 MB Unicode table needs SBCL
  2.6.10 or later: 2.6.9 on ARM64 kept compiler data alive until the end of the file and
  needed 4.4 GB of heap.

## How trust is stated

Two separate claims, never merged into one:

1. **The Bend code is correct with respect to its laws.** The regex's laws are proved by
   bend's checker over `regex.bend`. This says nothing about the Lisp.
2. **The Lisp answers as bend does.** `test/conformance.ts` runs every public function under
   bend and under the emitted Lisp on generated inputs, with each optional pass on and off.
   A value that differs fails; so does a limit the Lisp meets on a call Bend's native build
   answers. A limit neither answers is counted and listed. A case bend itself cannot run
   is compared with the native build's answer.
   The regex is also compared with Go's `regexp` on 43,000 cases. This is testing, not
   proof.

The documented divergences go in each release's README:

- a `Char` that isn't a Unicode scalar becomes U+FFFD in Lisp, where bend keeps the code;
- an `Array` is a flat vector of 2^depth slots, so a depth bend handles by sharing can
  exhaust the Lisp heap;
- `@unsafe` defs that use a non-Data value twice are refused at emit time.

## Open questions

- **Who writes the spec**, the Bend package's author or the person packaging it for Lisp?
- **Error detail.** A wrapper can only say "invalid pattern" until Bend's `compile` returns a
  reason. That's a change to the Bend package, not the emitter.
- **`:start`/`:end` and `Bytes`.** Offering cl-ppcre's keywords means a Bend `find` that
  takes a range, or a wrapper that slices (one copy). The faster `Bytes` path has no
  natural Lisp type; `(unsigned-byte 8)` vectors need a conversion that hasn't been written.
- **Licences.** Each hub package carries its own; a release bundling several must carry
  them all.
- **Where releases live**, and how Quicklisp or qlot users find them, is undecided.
- **Comparisons for json and csv.** Only the regex has been measured against a Lisp library.
