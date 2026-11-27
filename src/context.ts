import type { Unit } from "./ir/node.ts";
import type { Image, Names } from "./codegen/naming.ts";
import type { Name } from "./emit-cl.ts";
import type { PassNote } from "./pass/values.ts";
import type { ReportRec, file_new } from "./report.ts";

export const C = {
  // The image being emitted, when the emission is of every module of one (codegen/naming.ts, Image); null for one program.
  IMAGE: null as Image | null,
  // Set when the names of an emitted image were read (namesLoad): a describe of one of its modules takes symbols from them.
  NAMES: null as Map<string, Names["modules"][number]> | null,
  // The Bend book and its per-emission naming and lowering state.
  FL: undefined! as ReturnType<typeof file_new>,
  // The pass report records, in emission order.
  REPORT: [] as ReportRec[],
  // True while emitCl runs with --report: a pass that is switched off, or that stops before
  // it looks at each def, then still finds its candidates, to say why it stopped.
  REPORTING: false,
  // For the report: each call of Bool.pick that the value lowering met in the round at hand, by the def
  // that holds it, keyed by its test's term (a def can be emitted more than once in a round,
  // as an arm of each loop it shares), with why it stayed a call, or null where it became an if.
  PICK_SEEN: new Map<Name, Map<unknown, string | null>>(),
  // What the passes on the value phase said of each def, for --report.
  PASS_NOTES: new Map<Name, PassNote[]>(),
  // The directory of the core being emitted: module keys are relative to it.
  ROOT_DIR: "",
  // The root module's absolute file name.
  ROOT_FILE: "",
  // The runtime package in an image; a standalone core carries its own runtime.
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
  // The Lisp names of defs declared inline so far.
  INLINE_FNS: new Set<string>(),
  // The Lisp names of all the defs that are declared inline.
  INLINE_ALL: new Set<string>(),
  // The type table and the def heads of the file being emitted (lower/heads.ts).
  UNIT: undefined! as Unit,
  // Per product twin, by its name up to and including its $s or $mv
  // piece: whether that piece takes a record apart, and whether a pair.
  PAIR_TWIN_KINDS: new Map<string, { rec: boolean; pair: boolean }>(),
  // The Lisp constructor and type names, cached for this Bend book.
  SYMTAB: null as { fl: unknown; ctor: Map<Name, string>; type: Map<Name, string> } | null,
  // The struct accessor names, cached for a module of this Bend book.
  ACCESSORS: null as { at: string | null; book: unknown; set: Set<string> } | null,
  // Base defs replaced with a stub that signals why their body was refused.
  DUP_STUBS: new Map<Name, string>(),
  // The product pass report read by tests.
  PAIRS_REPORT: [] as string[],
  // The cell reuse pass report read by tests.
  REUSE_REPORT: [] as string[],
  // Constructors whose cells are filled in place; their struct slots must be writable.
  REUSED: new Set<string>(),
};
