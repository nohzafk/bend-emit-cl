# Cursors on the value phase: design notes

The second half of P (docs/p-values-plan.md): the text passes String Peel and Cursor
(src/opt/frames.ts `peelCl`, src/opt/cursor.ts) become src/pass/cursor.ts, on the value phase,
after src/pass/products.ts and before strictness is settled again. `BEND_EMIT_CUR=ir` turns it
on while it is compared with the text passes; then it is the default and the text goes.

## What the text passes do (evidence, read from the code)

- Pass 1, reader twin `<f>$peel`: a def that only reads the head and the empty test of a string
  parameter gets a twin with two more parameters, index and end. No report line.
- Pass 2, a tail loop that steps a parameter by `bstr-tail`: the parameter is taken as
  `(bstr-span v)` at entry; the step is `1+` of the index; the head is `(char-code (schar v i))`;
  the test is `(>= i len)`; returned as `(if (>= i len) "" (make-bstr-slice v i len))`.
- Pass 3, cursor: a greatest fixed point over (def, string parameter): a use that cannot stay a
  cursor removes the parameter. Variants `<g>$cur<positions>` are made only where called, at
  most 8 for a def; a variant that fails is refused and its callers pass the string. A variant
  whose every end is its cursor or "" gives the index (`(values fixnum &optional)`).
  A loop entry needs only a walk; other uses make a slice where they are. A string put in a
  closure or thunk is made a slice where the closure is made. A cursor inside a pair binder is
  refused. A loop of several defs is declined. Parameters must never hold a thunk.
- Report, pass `peel`: `applied, its string read in place`; `applied, string <params> carried as
  a cursor[ through <callees>][; a slice made where it is <where>]`; `declined: <reason>`.

## The design on the IR

A cursor is three values: `b` (Ty bstr), `i` and `e` (Ty idx). Five operations (P in
lower/to-values.ts): `:bstr-span s` gives the three; `:idx>= i e`; `:cur-head b i`;
`:idx+1 i`; `:cur-slice b i e` (the string again: "" at the end, else a slice).

A twin `f$cur<W>[$suf<j>]` takes each parameter in W as its three values. Its body is the
def's, rewritten with a table from variables to cursors:

- a Match on a cursor variable `s`: `(:if (:idx>= i e) nil-arm (let x (:cur-head b i) (let t$i
  (:idx+1 i) con-arm)))`, with `t` a cursor `(b, t$i, e)` in the arm; each binding only when
  read. The Match's own variable (`:as`) is the same cursor.
- a call of a def with a cursor variable where that def takes one: the twin, with the three.
- a Jump to itself: the three; an argument that is no cursor is spanned there.
- at an end of a `$suf` twin: the cursor's index; `""` is the end.
- the result of a `$suf` twin bound by a Let: a cursor `(b, r, e)` of the argument's string.
- anywhere else: `:cur-slice`.

Two kinds of twin:

- **walker**: the def hands the tail of parameter p back to itself (a Jump, or a call of
  itself) at p. W is those parameters. The def becomes an entry: span, call the twin, and for
  a `$suf` twin make the slice. Other uses in the twin make a slice where they are. Every
  caller with a cursor calls the twin; a caller's string for a parameter of W is spanned.
- **reader**: every use of p in the def stays a cursor (a Match, a hand-on to a parameter that
  takes one, an end of a `$suf` twin). The def keeps its body; a caller with a cursor calls the
  twin for the parameters it has cursors for. At most VARIANTS twins for a def.

Not candidates: a parameter that may hold a thunk; a def of a loop of several defs; a def whose
body is not lowered.

Differs from the text passes, on purpose:
- one mechanism instead of `$peel` and `$cur`; a walker is an entry and a worker, two defuns
  (tools/score/defs-keep.tsv is written for that);
- a walker that is no tail loop (a frame or buffer loop, made later by pass/loops.ts) is found
  by its call of itself, not by the printed loop;
- a Jump whose argument is another string is spanned, not declined;
- a string under a function value or in an argument that becomes a thunk is made a slice
  inside it, when it runs.

Left for later: a suffix inside several values (`$mv` with an index for the rest of the
string), which is what a parser that returns (value, rest) needs.
