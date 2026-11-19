import type { PairParts, ProdKind } from "./codegen/naming.ts";
import type { Name } from "./emit-cl.ts";
import type { ReportRec, file_new } from "./report.ts";

export const C = {
  FL: undefined! as ReturnType<typeof file_new>,
  // Laziness. bend computes an argument only when the callee needs it; the
  // emitted Lisp evaluates arguments before the call. A parameter that is not
  // forced on every path through its function's body (by the strictness pass
  // over the emitted body) is lazy: a caller passes a thunk for a non-trivial
  // argument there, and the body reads it through bforce. LAZY holds, per def,
  // one flag per live parameter; LAZYSYM the Lisp parameters of the def being
  // emitted that may hold a thunk; ANALYSIS each def's parameters and body as
  // emitted, for the next round of the strictness pass.
  LAZY: new Map<Name, boolean[]>(),
  LAZYSYM: new Set<string>(),
  // FORCE_TYPES: of an emitted defun, the type of what each lazy parameter holds once forced,
  // by the parameter's Lisp name; a name two arms of a loop give different types is left out.
  FORCE_TYPES: new Map<string, Map<string, string | null>>(),
  ANALYSIS: new Map<Name, { params: string[]; body: string }>(),
  // Thunk-free lazy parameters. A lazy parameter whose every caller passes a
  // value, never a thunk, is read without bforce and typed like a strict one:
  // an argument that is cheap and total is computed before the call (see
  // lazy_arg), so whether the callee needs it no longer matters. THUNKFREE holds
  // one flag per live parameter, true until some call site passes a thunk there
  // (THUNKED, filled in one round of emission); it only turns false, so the
  // rounds settle. Only where every call site is in this unit: with an
  // interface, a core of another module may call any def.
  THUNKFREE: new Map<Name, boolean[]>(),
  THUNKED: new Map<Name, boolean[]>(),
  // Why a parameter got a thunk, for the report: the first call site that passed one in the
  // round at hand (THUNK_WHY, filled anew each round as THUNKED is), and in the round where
  // the parameter stopped being thunk-free (THUNK_WHY_FIRST, kept over the rounds).
  THUNK_WHY: new Map<Name, string[]>(),
  THUNK_WHY_FIRST: new Map<Name, (string | undefined)[]>(),
  // --exports <file>: the export table, { <interface source>: [<def>, ...] }: the defs of each module
  // that another module refers to (an interface lists its module's own references under `uses`).
  // With it a module keeps its other defs to itself: the interface marks them closed, a module that
  // refers to one is refused, and only a listed def has parameters another module may pass a thunk
  // in. EXPORTED is the list of the module being emitted; null without --exports, when every def
  // is open to other modules.
  EXPORTS: null as Record<string, string[]> | null,
  EXPORTED: null as Set<Name> | null,
  REPORT: [] as ReportRec[],
  // True while emitCl runs with --report: a pass that is switched off, or that stops before
  // it looks at each def, then still finds its candidates, to say why it stopped.
  REPORTING: false,
  // The defs of this unit by the Lisp names of their defuns.
  // For the report: each call of Bool.pick that cl_call met in the round at hand, by the def
  // that holds it, keyed by its test's term (a def can be emitted more than once in a round,
  // as an arm of each loop it shares), with why it stayed a call, or null where it became an if.
  PICK_SEEN: new Map<Name, Map<unknown, string | null>>(),
  // Heap Frames Pass: [function, self-calls whose frame went to the heap, self-calls
  // left on the stack, heap frames that hold a closure, whether a pair result goes
  // through the frames as two values]
  FRAMES_REPORT: [] as [string, number, number, number, boolean][],
  IFACE_DIR: null as string | null,
  IFACE_EMIT: null as { emitter: string; imports: Map<string, string>; uses: Map<string, Set<string>> } | null,
  // The directory of the core being emitted: module keys are relative to it.
  ROOT_DIR: "",
  // True while Base itself is emitted (--base).
  BASE_SELF: false,
  // With --base-package, Base's data types (Maybe, ...) live in that one package,
  // so a value built by one core is the same value to every other core; with
  // --iface as well, Base's functions live there too and no core carries a copy.
  BASE_PKG: null as string | null,
  // With --runtime-package, the runtime (CL_RUNTIME) lives in that one package,
  // written once by --runtime; a core uses the package and carries no copy.
  RUNTIME_PKG: null as string | null,
  // --arena: an eligible public function runs in an arena (see the Arena section).
  ARENA: false,
  // --debug: the emitted Lisp is compiled for a run that can be traced back to Bend. The
  // file's policy keeps every frame and checks every declaration (POLICY_DEBUG), and a huge
  // body's local policy lowers only speed. The Bend passes run as without it, so a failure
  // happens in the same code.
  DEBUG: false,
  // Each public function of the last emitCl run with the arena on, and why it
  // stays on the heap, or null when it runs in an arena.
  ARENA_REPORT: [] as [Name, string | null][],
  INLINE_COST: new Map<string, number>(),
  NO_INLINE: new Set<Name>(),
  SINGLE_CALL: new Set<Name>(),
  // Per emitted function: its expanded cost, as cl_def measured it for the budgets.
  EXP_COST: new Map<string, number>(),
  // Functions refused inline by SINGLE_CALL alone: the Pair Values Pass may declare
  // their twins inline when a twin passes the other checks on its own body.
  TWIN_INLINE: new Set<string>(),
  PAIR_PARTS: new Map<string, { params: PairParts[]; ret: PairParts }>(),
  // The unit's record types by Bend name, each with its kind, or null for one that
  // is emitted as no struct with fields.
  RECORD_KINDS: new Map<Name, ProdKind | null>(),
  // Per twin of the Pair Values Pass, by its name up to and including its $s or $mv
  // piece: whether that piece takes a record apart, and whether a pair.
  PAIR_TWIN_KINDS: new Map<string, { rec: boolean; pair: boolean }>(),
  SYMTAB: null as { fl: unknown; ctor: Map<Name, string>; type: Map<Name, string> } | null,
  // the globals of the round of emission under way: name -> its forms
  LITS_TABLES: new Map<string, string>(),
  // Defs whose whole body is cheap, by Lisp name, with the size of the body: a
  // call of one is cheap too and costs its body. Not a loop, and its body calls
  // only defs already here, so a recursive def never joins. Filled anew in each
  // round of emission from each emitted body (updateLazy), callees first; a def
  // whose lazy parameter stops being thunk-free reads it through bforce and
  // drops out. A change from the last round runs another.
  CHEAP_DEFS: new Map<string, number>(),
  ACCESSORS: null as { book: unknown; set: Set<string> } | null,
  DUP_STUBS: new Map<Name, string>(),
  // ---- F32 Traps ----
  // Bend computes F32 as IEEE 754 does with its traps off: 0/0 and inf-inf are
  // NaN, 1/0 and an overflow are inf, a comparison with a NaN is false. SBCL
  // starts with the :overflow, :invalid and :divide-by-zero traps on, and its
  // float operations signal there. A public function that can reach F32 work
  // runs its body under ieee-floats, which masks those three traps for the call:
  // one switch of the float modes per call, none per operation. A thunk never
  // leaves the call that made it (a constructor's argument forces a lazy
  // parameter), a function-typed result is the public function's further
  // parameters, the arena runs the call on the same thread, and another
  // package's function (--iface, Base with --base) runs inside an importer's
  // public entry, which counts its F32 work from the interface. A closure inside
  // a result (a List of functions) is the one way out: the host calls it after
  // ieee-floats has ended, so its F32 work runs under SBCL's traps, and the F32
  // comparisons keep their own NaN tests (f32-eq).
  // F32_WORK holds the defs of this file that can reach F32 work.
  F32_WORK: new Set<Name>(),
  // True once a def of this file uses the bfwd functions, which the runtime then carries.
  FWD_USED: false,
  REBUILD_REPORT: [] as string[],
  PAIRS_REPORT: [] as string[],
  REUSE_REPORT: [] as string[],
  REUSED: new Set<string>(),
};
