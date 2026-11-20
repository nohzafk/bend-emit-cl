# R on the machine phase: working notes

Status: step 2 of `pass-pipeline-rfc.md` is done as written here: frames and the buffer are one
decision, in `src/pass/loops.ts`, and `src/codegen/print-frames.ts` writes both loops. The text
passes `unwindCl` and `fwdCl` are gone. The sections on what they did are kept as the record of
the rules that were ported.

## What Heap Frames does today (`src/opt/frames.ts`, `unwindCl`)

Input: one defun, either not a loop or a loop of one def with no variables of its own.

1. Every value the def returns (the ends of its body through `let`, `let*`, the arms of a
   match) is a site. A site's expression E is searched for a call of the def itself on a path
   that is always evaluated: through arguments of calls of defs, constructors, `cons` and
   arithmetic; not under a lambda, a thunk or a test.
2. Path empty: the call is in tail position, a jump.
3. Path not empty: E is the call in a hole, E[r]. The site pushes the variables the hole
   reads, and its number when the def has more than one such site, and jumps.
4. A site without such a call ends the def: r is set to the value and control goes to the
   unwind section, which pops a frame, binds its variables, sets r to the hole, and repeats
   until no frame is left.
5. No frame at all (only tail calls): a plain loop.
6. Pair result: when the declared result is a tuple and every hole reads r only through
   fst and snd and ends in a pair being made (seen through an inlined def), r is two
   variables and one tuple is made at the end. To be removed when P makes the twin with a
   multiple-value result.
7. Closure frame: when the hole reads a name that looks like a local the text walk did not
   see bound, the frame is `(lambda (r) E[r])`. On the IR the variables a hole reads are
   known exactly, so this case has no reason to exist.

Refusals: a call of itself with another number of arguments; a hole that reads one of the
pass's own names; a body with a loop, a block or a jump the pass does not follow; a def Forward
String takes.

## On the IR

The decision is per self-call site: `tail` (Jump), `buffer` (fwd; to be read), `frame`.
The representation states the decision and the printer writes the control:

- `Loop.frames?: { r: Var[]; sites: { saved: Var[]; hole: Node }[] }` — `r` is the result
  variable (two for the pair result); a site's `hole` reads `r` and `saved`.
- `Jump.frame?: number` — the site whose frame this jump pushes. A Jump without it is a tail jump.
- In a Loop with frames, an arm's end that is not a Jump sets `r` and unwinds.

The validator: `frame` names a site of the enclosing Loop; `saved` are variables in scope at
the Jump; the hole's free variables are `r` and `saved`; no Thunk or Lam of an arm captures a
loop slot (the canonical form 6 of the review).

Order of work:
1. Node fields, validator, printer (`showLoop`) for frames; test by a hand-built Loop.
2. The pass on a def's machine body: find the sites, build the Loop. Text `unwindCl` off for
   the defs it took; the report line stays as it is.
3. Read `fwdDef` and add `buffer` as the second kind of site.

## What Forward String does today (`src/opt/forward-string.ts`, `fwdDef`)

A def that returns a string and whose holes are only characters and strings put in front of
its call of itself, `bstr-con c (f ..)` and `bstr-append s (f ..)`, nested: the site writes the
pieces in order into a buffer of the loop (`bfwd-con`, `bfwd-append`) and jumps; an end without
a call joins the buffer in front of its value (`bfwd-done`). It also takes a call bound by a
let* earlier on the path and read under pieces in several arms; a def whose bound call is read
anywhere else, or left unread on a path, is refused.

So a site is one of three kinds, and a def has one mode:
- `tail`: a Jump.
- `buffer`: the hole is a chain of pieces in front of the call. `Jump.pieces?: Node[]`, each a
  character or a string, written before the jump; `Loop.buffer?: true`.
- `frame`: any other always-evaluated hole.
A def whose sites are tail and buffer only is a buffer loop; one with a frame site is a frame
loop, and its buffer-shaped holes are frames (as today, where frames gives way to fwd by def).

## Where the pass runs

After the strictness fixed point, on each def's machine body (`Def.body`), not inside the
rounds: a loop with frames inside the rounds would change what the strictness questions read.
A def the pass rewrites is printed again the way `unwindCl` writes it today: the declaims in
front of the defun stay, the defun becomes `(defun name ($0 ..) decls loop)`. The text passes
after it (peel's second walk, pairs, reuse, build) match the printed shape of these loops, down
to `FWD_PROG` and the form count of a prog, so until they are gone the printer writes a frame
loop and a buffer loop as the text passes wrote them.

What the IR pass drops against the text pass: the closure frame (rule 7) and the refusal for a
hole that reads the pass's own names (variables are objects). What it keeps for now: the pair
result (rule 6), read through an inlined def's body, which on the IR is that def's `Def.body`.

## What the frames step did differently from these notes

- The pair result is not in the IR. `showFrameLoop` decides it on the text of the holes with the
  text pass's functions, and says so in its header: it goes when P returns several values.
- A call of the def in tail position under a Bool.pick (`(if c (f ..) x)`) is a Jump: the pass
  makes the pick a Match on the Bool so that a round can end in it. The text pass wrote such a
  def as a loop with an empty frame list and `bunwind`; it is a plain Loop now.
- "Always evaluated" is asked of the node's form: a Call, Make or Prim passes when its form is a
  head `sx_call_head` accepts over exactly its children's forms. A call of another module's def
  does not pass (its head is `pkg::$name`), as in the text pass.
- Against the text pass, the image differs in two files: two loops of kit/regex/regex lose
  `$k` and their five returns through `bunwind`, and one `if` of context/prompt is a `cond`.

## What the buffer step did

- A def is tried as a buffer loop first, whole; when it is none, its sites are tail or frame.
  A def with one buffer-shaped site and one frame site is a frame loop.
- The buffer loop is `Loop.buffer` and `Jump.pieces`; the buffer's two variables are the
  printer's, not nodes.
- Against the text pass: a def whose Lisp name is `$fb` or `$fp` is no longer refused (a
  function's name and a variable's do not meet); a literal or a thunk in a bound call's pieces or
  arguments gets no temporary, since making it later changes nothing. The image's 83 modules read
  as the same forms.
