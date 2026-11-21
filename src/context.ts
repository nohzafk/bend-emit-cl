import type { Unit } from "./ir/node.ts";
import type { Image } from "./codegen/naming.ts";
import type { Name } from "./emit-cl.ts";
import type { PassNote } from "./pass/values.ts";
import type { ReportRec, file_new } from "./report.ts";

export const C = {
  // The image being emitted, when the emission is of every module of one (codegen/naming.ts, Image); null for one program.
  IMAGE: null as Image | null,
  // True when the names of an emitted image were read (namesLoad): a describe of one of its modules takes symbols from them.
  NAMES: false,
  FL: undefined! as ReturnType<typeof file_new>,
  // Laziness. bend computes an argument only when the callee needs it; the
  // emitted Lisp evaluates arguments before the call. A parameter that its def's
  // body does not read on every path is lazy: a caller passes a thunk for an
  // argument that is not cheap, and the body reads it through bforce. The three
  // tables are settled on the value-phase bodies before any def is lowered to
  // the machine phase (pass/strict.ts). LAZY: per def, one flag per live parameter.
  LAZY: new Map<Name, boolean[]>(),
  // Thunk-free lazy parameters. A lazy parameter whose every caller passes a
  // value, never a thunk, is read without bforce and typed like a strict one.
  // THUNKFREE holds one flag per live parameter, false where some call of this
  // unit passes a thunk or a variable that may hold one. Only where every call
  // site is in this unit: with an interface, a core of another module may call any def.
  THUNKFREE: new Map<Name, boolean[]>(),
  // The defs whose body is cheap and total, with what it costs, and the order the analysis had the defs in: a call
  // of a cheap def given before the def at hand is cheap too (pass/strict.ts, stepsSeen).
  STEPS: { steps: new Map<Name, number>(), order: new Map<Name, number>() },
  // Why a parameter may hold a thunk, as the analysis found it: for the report, where the lowering met no such call.
  THUNK_FOUND: new Map<Name, ({ from: Name } | undefined)[]>(),
  // Why a parameter got a thunk, for the report: the first call site that passed one, as the lowering met it.
  THUNK_WHY: new Map<Name, string[]>(),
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
  // For the report: each call of Bool.pick that the value lowering met in the round at hand, by the def
  // that holds it, keyed by its test's term (a def can be emitted more than once in a round,
  // as an arm of each loop it shares), with why it stayed a call, or null where it became an if.
  PICK_SEEN: new Map<Name, Map<unknown, string | null>>(),
  // What the passes on the value phase said of each def, for --report.
  PASS_NOTES: new Map<Name, PassNote[]>(),
  // Heap Frames Pass: [function, self-calls whose frame went to the heap, self-calls
  // left on the stack, heap frames that hold a closure, whether a pair result goes
  // through the frames as two values]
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
  INLINE_FNS: new Set<string>(), // the Lisp names of the defs declared inline so far
  NO_INLINE: new Set<Name>(),
  // Which defs are declared inline, their sizes in nodes, and the defs a unit of very many defs holds back (pass/inline.ts).
  INLINE: { size: new Map<Name, number>(), exp: new Map<Name, number>(), inline: new Set<Name>(), single: new Set<Name>() },
  // The type table and the def heads of the file being emitted (lower/heads.ts).
  UNIT: undefined! as Unit,
  // Per product twin, by its name up to and including its $s or $mv
  // piece: whether that piece takes a record apart, and whether a pair.
  PAIR_TWIN_KINDS: new Map<string, { rec: boolean; pair: boolean }>(),
  SYMTAB: null as { fl: unknown; ctor: Map<Name, string>; type: Map<Name, string> } | null,
  // the globals of the round of emission under way: name -> its forms
  LITS_TABLES: new Map<string, string>(),
  ACCESSORS: null as { at: string | null; book: unknown; set: Set<string> } | null,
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
  PAIRS_REPORT: [] as string[],
  REUSE_REPORT: [] as string[],
  REUSED: new Set<string>(),
};
