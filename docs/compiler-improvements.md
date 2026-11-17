# Compiler improvement suggestions

`bend-emit-cl` is already usable. This note proposes five ways to improve the compiler itself, with code references and checks for future work.

**Attention Conservation Notice**

- **For:** maintainers changing the compiler's analyses, optimizations, or module interfaces.
- **What:** opportunities in intermediate representations, correctness checks, diagnostics, string lowering, and separate compilation.
- **Action:** use the suggested order to choose a bounded change; settle its open design choices before implementation.
- **Skip if:** you only need to compile a package; use the [README](../README.md) instead.

Status: recommendations, not an implementation contract. The exact IR structure, interface format, debug policy, and release-check policy remain open.

The observations below come from reading the implementation and tests. No tests or benchmarks were run for this note; the measurements in linked documents are historical results, not new measurements.

## Starting point and suggested order

The compiler already uses checked Bend terms, erases proofs and type parameters, infers strictness, compiles tail loops, and removes some intermediate strings, pairs, and records. It also supports shared runtimes and module interfaces; the proposals extend those facilities rather than replace them.

A useful order is:

1. Extend correctness checks (S2) and explain optimization decisions (S3).
2. Improve the intermediate representation one pass at a time (S1).
3. Use cross-call string cursors as a concrete performance target (S4).
4. Add interface validation and reliable incremental builds as module use grows (S5).

S1 has the highest long-term architectural value. S2 and S3 make later changes easier to check and diagnose; none is a prerequisite for continuing to use the compiler.

These are separate directions, not one implementation task. A change should have its own scope and checks before the next direction depends on it.

## S1. Retain semantic information through optimization

### What exists

The frontend supplies checked Bend `HTerm` values. The backend emits Lisp text, parses function bodies for strictness analysis, and applies further transformations to Lisp text or parsed S-expressions.

The existing S-expression representation is `type Sx = string | Sx[]`. Types and other facts also live in side tables and generated declarations; the tree itself does not carry them explicitly.

References: [`Sx` and its parser](../src/emit-cl.ts#L3183), [strictness iteration](../src/emit-cl.ts#L6046), and [final pass order](../src/emit-cl.ts#L6119).

### Suggested change

Develop an intermediate representation (IR), the compiler's internal form for analysis and rewriting, that retains the information later passes need:

- Value types and unique identities for variable bindings.
- Evaluation information: an available value versus a value that may be delayed in a thunk.
- Ownership facts that justify an in-place update under Bend's existing rules.
- The originating Bend function and source location, where available.

This need not be a new compiler framework. Extending the existing tree with metadata or introducing a small typed tree are both candidates; compare their migration cost before choosing.

Migrate one pass at a time and keep the existing output working. Do not require LLVM, a complete SSA representation, or a new frontend.

### Why and how to check it

Some passes recover facts by recognizing particular Lisp forms or text layouts. Keeping the facts explicitly can reduce that dependency and make transformations easier to inspect.

Start with a pass whose current shape restrictions are understood, such as `peelCl`. Check binding references, call arities, multiple-value conventions, and type declarations at its boundary; use semantic tests to check evaluation behavior.

Keep one authoritative representation at each boundary. Maintaining independently edited text and trees would add a synchronization problem without removing the existing analysis burden.

## S2. Expand differential checks beyond inputs to fixed programs

### What exists

The conformance harness compares Bend and Lisp results on seeded generated inputs. It can isolate failures by function and case, retain generated drivers, and test separately emitted modules.

The regression suite also checks lazy branches, affine-use restrictions, closures, deep recursion, and several optimization modes. These checks should stay.

Coverage has limits: the conformance harness skips functions with erased parameters, functions without parameters, and types it cannot construct or print. Its failure isolation does not shrink an individual failing input or program.

References: [coverage filtering](../test/conformance.ts#L129), [input generation](../test/conformance.ts#L201), [failure isolation](../test/conformance.ts#L558), and [regression tests](../test/emit-cl.test.ts).

### Suggested change

Extend the existing harness rather than introduce a second test system:

- Bring more currently skipped function shapes and types into differential checks.
- Generate small, well-typed program variants as well as input values.
- Compare selected optimization modes on the same program and inputs.
- Preserve the source, seed, inputs, and compiler options for failures, then reduce them to smaller counterexamples.

Program variants can begin with a few templates: an unused branch containing expensive or failing work; a pair passed through a loop or closure; an affine value consumed on different branches; and a call across a module boundary. They do not require a generator for the whole Bend language.

Choose optimization combinations that exercise shared assumptions, such as laziness with pair splitting or heap frames with string rewriting. Do not start with an exhaustive matrix of every switch.

### Check semantics and report missing coverage

Compare against a baseline that preserves Bend's evaluation rules and disables only optional optimizations. Eagerly evaluating every argument is not a valid reference implementation for lazy behavior.

Keep documented limits, such as the immediate `Nat` cap, distinct from unexpected semantic differences. Add explicit checks for their intended errors rather than silently treating them as ordinary mismatches or accepting arbitrary differences.

[`test.sh`](../test.sh#L16) currently skips conformance when the Bend CLI is unavailable, then prints that all checks passed. Make the summary distinguish a passed comparison from one that did not run; decide whether release checks must require the pinned oracle.

A successful result should make clear which functions and cases were compared, which were skipped, and which the reference evaluator could not execute. These tests increase defect detection; they are not a proof of compiler correctness.

## S3. Explain missed optimizations and map failures back to Bend

### What exists

The compiler reports lazy and thunk-free parameters, arena eligibility, and selected frame, pair, forward-string, and record-rebuild transformations. Frontend errors already use Bend's error formatter.

The generated runtime defaults to `(speed 3) (safety 1) (debug 0)`. Existing reports do not provide a general explanation of why a candidate transformation was declined.

References: [runtime policy](../src/emit-cl.ts#L2494), [checker error handling](../src/emit-cl.ts#L5925), and [CLI reports](../src/emit-cl.ts#L6582).

### Suggested change

Extend the reports to include missed opportunities and the condition that prevented each transformation. For example, a proposed diagnostic could say that a string parameter remained a slice because a call passes it to a function whose use of that string is not understood.

This is a proposed diagnostic, not existing output or a claim that the transformation is always safe. The report should identify the function and failed condition without claiming an unmeasured speedup.

Add a debug build mode and begin with function-level mappings from generated Lisp functions to Bend functions and source files. Include generated helper variants in that mapping; expression-level mappings can follow later.

### How to check it

Use small fixtures where one condition permits a transformation and another prevents it. Check that reports name the relevant condition and that enabling reports does not change the generated program's behavior.

For debug mappings, trigger a backend or runtime failure and check that the diagnostic identifies the original Bend function. Choose the debug optimization settings explicitly; this note does not prescribe fixed `safety` or `debug` values.

## S4. Carry string cursors across calls when their uses allow it

### What exists

`peelCl` already converts selected string walkers into loops over a base string and indexes. It recognizes certain reader functions but declines transformations when the string has additional uses outside those recognized forms.

The [regex performance notes](regex-open.md#3-the-string-dfa-allocates-a-slice-per-character-emitter) record a DFA loop that still allocates a slice per character because the string also goes to other calls. That identifies a concrete candidate; its current cost needs to be measured again before work starts.

Reference: [`peelCl`](../src/emit-cl.ts#L4408).

### Suggested change

Extend escape analysis, which determines where a value must remain available as an object. Keep a string as `(base, index, end)` through loops and eligible calls, and construct a slice only where an operation actually needs the string object.

A called function may get a cursor-specialized variant when its uses permit that representation. Keep the ordinary entry point for other callers and bound the number of generated variants.

Preserve delayed evaluation, closure captures, returned values, and the existing slice-retention rules. A call boundary alone need not force materialization, but an unknown use must remain conservative.

### How to check it

Compare the same program and inputs with and without the transformation. Measure allocated bytes by object kind and total call time, including any slice construction or conversion at boundaries.

Include calls that only read characters, calls that return the remaining string, and cases that retain it in a structure or delayed computation. Check both semantic results and whether allocation actually moved out of the hot loop.

## S5. Validate module interfaces before adding build caches

### What exists

`--iface` already supports separate compilation. Its interface records package and source identity, function symbols and lazy masks, constructors, types, and public symbols; the emitter writes interface files atomically.

The current interface schema does not declare compiler, runtime-ABI, source-content, or dependency fingerprints. An ABI is the agreement between modules about value representations and calling conventions.

References: [`Iface` and loading](../src/emit-cl.ts#L377) and [interface generation](../src/emit-cl.ts#L6340).

### Suggested change

Record enough information to reject incompatible or stale interfaces and decide which modules require rebuilding. Candidate inputs include the compiler and Bend checker identities, runtime ABI, relevant compiler options, source content, and imported interface dependencies.

Define compatibility and invalidation rules before relying on a cache. If FASLs are cached too, account for the SBCL version and target platform as well as the generated Lisp.

This is not evidence that current full builds link incompatible modules. Full rebuilds can maintain consistency; the proposal makes separate and incremental builds check their own assumptions.

### How to check it

Change an imported module's calling convention, data representation, or relevant compiler setting. Check that dependent artifacts are rebuilt or refused with a useful diagnostic rather than silently reused.

Also check the unchanged case: identical inputs should reuse the appropriate artifact. The interface schema and the distinction between an implementation change and an interface change remain design choices.

## Scope limits

These suggestions do not propose a new C or LLVM backend, a uniform flat representation for every ADT, or SIMD as the runtime's organizing principle. They also do not change the supported Bend semantics or promise that existing workload timings will improve.

Keep SBCL responsible for machine-level compilation. Concentrate the emitter's analyses on source-language information that would otherwise be lost: types, delayed evaluation, ownership, and opportunities to avoid intermediate objects.

## Related material

- [Current architecture and optimization techniques](techniques.md)
- [Memory ideas from Goose and Jai](memory-ideas.md)
- [SIMD experiment conclusions and limits](simd-fold-experiment.md)
- [Open regex performance questions](regex-open.md)
