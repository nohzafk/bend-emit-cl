import { appendFileSync } from "node:fs";
import * as Bend from "../vendor/bend/bend2/bend.ts";
import { f32Work } from "./codegen/f32-entry.ts";
import { HUGE_UNIT_DEFS, imageDef, keyModule, name_id } from "./codegen/naming.ts";
import { showDef } from "./codegen/print-def.ts";
import { C } from "./context.ts";
import { die } from "./emit-support.ts";
import type { Name } from "./emit-cl.ts";
import { loop_of } from "./frontend/reach.ts";
import { fun_of, fun_runs, intr_of, term_any, tld_of } from "./frontend/terms.ts";
import { BINDING_MATCH_ENDS, callTargets, children, mapEnds } from "./ir/node.ts";
import type { Def, Node, Unit, Var } from "./ir/node.ts";
import type { Ty } from "./ir/types.ts";
import { dup_check } from "./lower/dup-check.ts";
import { headOf, headTwin, TWINS, unitCheck, unitReset } from "./lower/heads.ts";
import { cl_def } from "./lower/machine-def.ts";
import { P } from "./codegen/templates.ts";
import { show } from "./codegen/print.ts";
import { consts_table, lits_table } from "./lower/match.ts";
import { bare } from "./lower/to-values.ts";
import { lowerDefValues, rebuildDefValues, valuesOf } from "./lower/value-body.ts";
import { bounded, BOUNDED_SUFFIX } from "./pass/bounded.ts";
import { cursors } from "./pass/cursor.ts";
import { inlineCl, LIMITS, size } from "./pass/inline.ts";
import type { InlineIn } from "./pass/inline.ts";
import { loopsCl } from "./pass/loops.ts";
import { mergeLoop } from "./pass/merge.ts";
import { products } from "./pass/products.ts";
import { reuseCells } from "./pass/reuse.ts";
import { suffix } from "./pass/sig.ts";
import type { Sig } from "./pass/sig.ts";
import { sinkCalls } from "./pass/sink.ts";
import { STRICT_OPS } from "./pass/strict-ops.ts";
import { bodyLowered, unreadOnSomePath } from "./pass/strict.ts";
import { sums } from "./pass/sums.ts";
import { tables } from "./pass/tables.ts";
import { tailsCl } from "./pass/tails.ts";
import { reportNotes } from "./pass/values.ts";
import { report, reportLocal, reportPicks, reportRef } from "./report.ts";

type ValueDef = { id: Name; params: Var[]; body: Node; loop: Name[] };

interface PipelineState {
  unit: Unit;
  reachableDefs: [Name, Bend.Def][];
  defPos: Map<Name, number>;
  f32Defs: Set<Name>;
  maxRounds: number;
  ins: ValueDef[];
  twinIns: ValueDef[];
  rootOf: Map<Name, Name>;
  twinsOf: Map<Name, Name[]>;
  rawDefKeys: Name[];
  reuseTwins: Map<Name, Name>;
  rawDefTexts: string[];
  textMods: string[]; // in an image, the module of each text
  pubs: ReadonlySet<Name>; // the defs that may have a public entry
}

// The @unsafe defs of Base that run as a template:
// Array.get_unchecked: its elements are Data (-T: Data), and the template gives the array back
// and reads one element of it; @unsafe is for the index, which the caller promises is in range.
const UNSAFE_TEMPLATES = new Set(["Array.get_unchecked"]);

export function preparePipeline(pruneBase: boolean, pubs: ReadonlySet<Name> = new Set()): PipelineState {
  // Emit all reachable defs in topological post-order (callees before callers)
  // so SBCL can inline `(declaim (inline ...))` leaf helpers into loops.
  // Visit dependencies of an entire mutual tail-loop SCC together so none of
  // its helpers are defined after a member of the SCC that inlines it.
  const visitedTopo = new Set<Name>();
  const topoOrder: Name[] = [];
  // the root whose traversal is under way, and for each def the root whose traversal met it first
  let seed: Name = "";
  const metFrom = new Map<Name, Name>();
  const visitTopo = (k: Name) => {
    if (visitedTopo.has(k) || !C.FL.srcs.has(k)) return;
    const loop = loop_of(k);
    const scc = loop.length > 1 ? loop : [k];
    for (const m of scc) visitedTopo.add(m);
    for (const m of scc) {
      const tld = tld_of(m);
      if (fun_runs(tld)) {
        term_any(fun_of(m).h!, (s) => {
          if (s.$ === "Ref" && !intr_of(s.k)) visitTopo(s.k);
          return false;
        });
      }
    }
    for (const m of scc) {
      if (C.FL.srcs.has(m)) {
        topoOrder.push(m);
        metFrom.set(m, seed);
      }
    }
  };
  // When Base is pruned in an image, its reachable non-template defs were discovered from modules
  // rather than seeded ahead of them: visit them first so any template instance Base calls stays in Base.
  const topoSeeds = C.IMAGE && pruneBase ? [...[...C.FL.srcs].filter((k) => !k.includes(":") && !k.includes("~")), ...[...C.FL.srcs].filter((k) => k.includes(":") || k.includes("~"))] : C.FL.srcs;
  for (const k of topoSeeds) {
    seed = k;
    visitTopo(k);
  }
  if (C.IMAGE) {
    // A def is its key's module's. An instance of a template is the module's whose defs reach it first: the roots
    // are in load order, Base's first, so that module has every type the instance was made for. The defs of a
    // module are put together, each module's in the order the traversal gave them.
    const im = C.IMAGE;
    const at = new Map([...im.mods.keys()].map((id, i) => [id, i]));
    const modOf = (k: Name): string => keyModule(k.includes("~") && metFrom.get(k) !== k ? metFrom.get(k)! : k);
    for (const k of topoOrder) if (!at.has(modOf(k))) die(`bend-emit-cl: ${k} is of no module of the image`);
    const grouped = topoOrder
      .map((k, i) => [k, i] as const)
      .sort((a, b) => at.get(modOf(a[0]))! - at.get(modOf(b[0]))! || a[1] - b[1])
      .map(([k]) => k);
    topoOrder.splice(0, topoOrder.length, ...grouped);
    for (const k of topoOrder) if (fun_runs(tld_of(k))) imageDef(k, modOf(k));
  }

  const reachableDefs = topoOrder.map((k) => [k, tld_of(k)] as [Name, Bend.Def]).filter(([, d]) => fun_runs(d));

  // An @unsafe def that may use a non-Data value twice is refused; one of Base's
  // is emitted as a function that signals, so Base still builds.
  C.DUP_STUBS = new Map();
  // An @unsafe def of Base that runs as a template of the emitter is not among the defs, so it is
  // neither checked nor a reason to turn cell reuse off: its template is what runs, and it is
  // listed in UNSAFE_TEMPLATES with why that template uses no non-Data value twice.
  for (const k of Object.keys(C.FL.book.tlds)) {
    const t = C.FL.book.tlds[k];
    if (t?.$ === "Def" && t.u === true && intr_of(k) && !UNSAFE_TEMPLATES.has(Bend.name_key(k))) die(`@unsafe def ${Bend.name_key(k)} has a template, and nothing says that the template uses no non-Data value twice (UNSAFE_TEMPLATES)`);
  }
  for (const [k, d] of reachableDefs) {
    if (d.u !== true || intr_of(k)) continue;
    const why = dup_check(k);
    if (why === null) continue;
    if (d.b === true) C.DUP_STUBS.set(k, why);
    else die(why);
  }

  const f32Defs = f32Work(reachableDefs.map(([k]) => k));

  const defPos = new Map<Name, number>(reachableDefs.map(([k], i) => [k, i]));
  unitReset();
  // what the value phase saw of Bool.pick: recorded when the value-phase body is made
  C.PICK_SEEN = new Map();
  C.PASS_NOTES = new Map();
  return {
    unit: C.UNIT,
    reachableDefs,
    defPos,
    f32Defs,
    maxRounds: 0,
    ins: [],
    twinIns: [],
    rootOf: new Map(),
    twinsOf: new Map(),
    rawDefKeys: [],
    reuseTwins: new Map(),
    rawDefTexts: [],
    textMods: [],
    pubs,
  };
}

type Twin = { id: Name; of: Name; params: Var[]; ret: Ty; body: Node };

function registerTwin(s: PipelineState, t: Twin, fname: string, variant: string, loop: Name[], extra: { onStack?: true } = {}): void {
  const h = headOf(t.of);
  C.FL.ids.set("$" + t.id, fname);
  C.FL.taken.add(fname);
  headTwin(
    {
      id: t.id,
      module: h.module,
      params: t.params.map((v) => ({ v })),
      ret: t.ret,
      body: null,
      values: t.body,
      loop,
      inline: "no",
      ...extra,
      origin: { ...h.origin, variant },
    },
    fname,
    t.of,
  );
  const root = s.rootOf.get(t.of) ?? t.of;
  (s.twinsOf.get(root) ?? s.twinsOf.set(root, []).get(root)!).push(t.id);
  s.rootOf.set(t.id, root);
  s.twinIns.push({ id: t.id, params: t.params, body: t.body, loop });
}

function hasValueBody(k: Name): boolean {
  return !intr_of(k) && bodyLowered((d) => C.DUP_STUBS.has(d), k, loop_of(k));
}

// Each def is lowered and then rebuilt (pass/rebuild.ts) before the next is lowered: a def the lowering
// refuses stops the run with the IR dump of the defs before it written.
function lowerValues(s: PipelineState): void {
  for (const [k] of s.reachableDefs) if (hasValueBody(k)) rebuildDefValues(lowerDefValues(k));
}

// A binary-search tree of defs is a table its root searches (pass/tables.ts). A node def of such a tree that no
// def left calls and that has no entry is not emitted.
function tableTrees(s: PipelineState): void {
  const ins = s.reachableDefs.flatMap(([k]) => (hasValueBody(k) ? [{ id: k, params: headOf(k).params.map((q) => q.v), ret: headOf(k).ret, body: valuesOf(headOf(k)) }] : []));
  const closed = (n: Node): boolean => (n.$ === "Lit" || n.$ === "Make") && children(n).every(closed);
  // A constant the vector can hold: a closed leaf the printer writes as a number, a string, nil or t, or as conses
  // of those. A list in the vector is one list every call gives: no pass writes into a cell it did not make.
  const constant = (n: Node): string | null => {
    if (!closed(n)) return null;
    const t = show(n);
    if (/^(-?\d+|nil|t|"(?:[^"\\]|\\.)*")$/s.test(t)) return t;
    if (n.$ !== "Make" || n.args.length !== 2 || !t.startsWith("(cons ")) return null;
    const head = constant(n.args[0]!);
    const tail = constant(n.args[1]!);
    if (head === null || tail === null) return null;
    return tail === "nil" ? `(${head})` : tail.startsWith("(") ? `(${head} ${tail.slice(1)}` : null;
  };
  const r = tables(s.unit, ins, { table: (vals) => lits_table(vals.map(String)), consts: consts_table, constant, at: P.treeAt, aref: P.aref, lt: P.lt, pick: P.if, isLt: "u32_is_lt" });
  if (process.env.BEND_EMIT_TABLES_LOG) appendFileSync(process.env.BEND_EMIT_TABLES_LOG, r.notes.map((x) => `${name_id("$", x.def)}\t${x.text}\n`).join(""));
  if (r.bodies.size === 0) return;
  for (const [id, body] of r.bodies) headOf(id).values = body;
  const gone = new Set([...r.members].filter((m) => !s.pubs.has(m) && !r.bodies.has(m)));
  const callees = (k: Name): Name[] => {
    if (r.bodies.has(k)) return callTargets(r.bodies.get(k)!);
    const out: Name[] = [];
    if (fun_runs(tld_of(k))) term_any(fun_of(k).h!, (t) => (t.$ === "Ref" && out.push(t.k), false));
    return out;
  };
  const keep = (k: Name): void => {
    if (gone.delete(k)) callees(k).forEach(keep);
  };
  for (const [k] of s.reachableDefs) if (!gone.has(k)) callees(k).forEach(keep);
  if (gone.size === 0) return;
  s.reachableDefs = s.reachableDefs.filter(([k]) => !gone.has(k));
  s.defPos = new Map(s.reachableDefs.map(([k], i) => [k, i]));
  for (const k of gone) {
    s.f32Defs.delete(k);
    s.unit.defs.delete(k);
  }
}

function mergeLoops(s: PipelineState): void {
  const { reachableDefs, defPos, unit } = s;
  // A loop of several defs that one of them can run alone is that def's loop from here on (pass/merge.ts); the
  // others are defs that call it. The one is the def some body calls; with none called, the first that can.
  const groups = new Map<Name, Name[]>();
  for (const [k] of reachableDefs) {
    const g = loop_of(k);
    if (g.length > 1 && !groups.has(g[0]!) && g.every((m) => defPos.has(m) && !intr_of(m) && !C.DUP_STUBS.has(m))) groups.set(g[0]!, g);
  }
  if (groups.size > 0) {
    const called = new Set<Name>();
    const see = (n: Node): void => {
      if (n.$ === "Call") called.add(n.def);
      children(n).forEach(see);
    };
    for (const [k] of reachableDefs) if (hasValueBody(k)) see(valuesOf(headOf(k)));
    for (const g of groups.values()) {
      const ins = g.map((m) => ({ id: m, params: headOf(m).params.map((p) => p.v), body: valuesOf(headOf(m)) }));
      const kept = g.filter((m) => called.has(m));
      if (kept.length > 1) {
        for (const m of g) report("loop", name_id("$", m), "declined: bodies call more than one def of its loop");
        continue;
      }
      let one: Name | null = null;
      for (const e of kept.length === 1 ? kept : g) {
        const body = mergeLoop(unit, ins, g.indexOf(e), { pick: (n) => n.$ === "Prim" && n.op === P.if });
        if (body === null) continue;
        headOf(e).values = body;
        one = e;
        break;
      }
      if (one === null) {
        const why = kept.length === 1 ? `the one def of its loop that bodies call, ${reportRef(name_id("$", kept[0]!))}, cannot run the loop alone` : "no def of its loop can run the loop alone";
        for (const m of g) report("loop", name_id("$", m), "declined: " + why);
        continue;
      }
      for (const m of g) {
        const h = headOf(m);
        h.loop = m === one ? [m] : [];
        C.FL.loops.set(m, h.loop);
        if (m === one) continue;
        // the def's body again, now that a call of a def of the old loop is a call
        C.PASS_NOTES.delete(m);
        rebuildDefValues(lowerDefValues(m));
      }
      const rest = g.filter((m) => m !== one).map((m) => reportRef(name_id("$", m)));
      report("loop", name_id("$", one), `applied, it runs alone the loop it was in with ${rest.join(", ")}`);
    }
  }
}

function measureStrictnessBudget(s: PipelineState): void {
  const { reachableDefs } = s;
  // Measure signatures before the optional sink stage, even when it is off.
  const paramCount = reachableDefs.reduce((n, [k]) => n + fun_of(k).live.length, 0);
  s.maxRounds = Math.max(100, (reachableDefs.length + 2 * paramCount) * 2 + 20);
}

function sinkArguments(s: PipelineState): void {
  const { reachableDefs, maxRounds, unit } = s;
  // A small def's body at a call that passes a computed argument to a parameter not every path reads, the
  // argument where the body reads it (pass/sink.ts). A call of the def itself that a path now ends in is a Jump.
  const ins = reachableDefs.flatMap(([k]) => {
    if (!hasValueBody(k)) return [];
    const h = headOf(k);
    return [{ id: k, params: h.params.map((q) => q.v), body: valuesOf(h), loop: h.loop }];
  });
  const unread = unreadOnSomePath(ins, STRICT_OPS, maxRounds);
  const byId = new Map(ins.map((d) => [d.id, d]));
  const pick = (n: Node) => n.$ === "Prim" && n.op === P.if;
  for (const d of ins) {
    const r = sinkCalls(unit, d, byId, (x) => unread.get(x) ?? [], { pick, constant: (n) => n.$ !== "Var" && bare(n), size });
    if (r === null) continue;
    const h = headOf(d.id);
    const at = h.loop.indexOf(d.id);
    let jumps = 0;
    // or and and give their second operand's value when they evaluate it: a call of the def there ends the path too
    const bool = (value: boolean): Node => ({ $: "Make", ctor: value ? "True" : "False", args: [], ty: { k: "bool" } });
    const ends = (n: Node): Node =>
      mapEnds(
        n,
        (t) => {
          if (t.$ === "Call" && t.def === d.id && !t.declared) return jumps++, { $: "Jump", to: Math.max(at, 0), args: t.args, ty: t.ty };
          if (t.$ !== "Prim" || (t.op !== P.or && t.op !== P.and) || t.args.length !== 2) return t;
          const before = jumps;
          const rest = ends(t.args[1]!);
          if (jumps === before) return t;
          return { $: "Prim", op: P.if, args: t.op === P.or ? [t.args[0]!, bool(true), rest] : [t.args[0]!, rest, bool(false)], ty: t.ty };
        },
        { ...BINDING_MATCH_ENDS, choice: pick },
      );
    h.values = ends(r.body);
    if (jumps > 0 && at < 0) {
      h.loop = [d.id];
      C.FL.loops.set(d.id, h.loop);
    }
    report("sink", name_id("$", d.id), `applied, in place of a call: the body of ${r.took.map((e) => reportRef(name_id("$", e))).join(", ")}` + (jumps > 0 && at < 0 ? "; a call of itself now ends a path, so it is a loop" : ""));
  }
}

function splitProducts(s: PipelineState): void {
  const { reachableDefs, unit } = s;
  // Read the heads after merge and sink, which may replace both the cached bodies and loop membership.
  const ins: ValueDef[] = reachableDefs.flatMap(([k]) => {
    if (!hasValueBody(k)) return [];
    const h = headOf(k);
    const body = valuesOf(h);
    return [{ id: k, params: h.params.map((q) => q.v), body, loop: h.loop }];
  });
  const PAIR_PRIMS = new Set(["array_get", "array_get_unchecked", "array_swap", "nat_divmod"]);
  const pr = products(
    unit,
    ins.map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
    { pairPrim: (n) => n.$ === "Prim" && PAIR_PRIMS.has(n.op), pick: (n) => n.$ === "Prim" && n.op === P.if, fn: (d, sig) => name_id("$", d) + (sig ? suffix(sig) : ""), local: (v) => reportLocal(v.hint) },
  );
  if (C.REPORTING) for (const x of pr.notes) report("pairs", name_id("$", x.def), x.text);
  for (const d of ins) {
    d.body = pr.bodies.get(d.id)!;
    headOf(d.id).values = d.body;
  }
  // what each twin takes apart, for its origin line
  const holds = (r: Sig["params"][number] | Sig["ret"], rec: boolean): boolean => r.k === "prod" && ((r.kind !== "pair") === rec || r.parts.some((x) => holds(x, rec)));
  const kindsOf = (rs: (Sig["params"][number] | Sig["ret"])[]) => ({ rec: rs.some((x) => holds(x, true)), pair: rs.some((x) => holds(x, false)) });
  C.PAIR_TWIN_KINDS = new Map();
  C.PAIRS_REPORT = [];
  for (const t of pr.twins.values()) {
    const h = headOf(t.of);
    const variant = suffix(t.sig);
    const fname = name_id("$", t.of) + variant;
    const mv = t.sig.ret.k === "prod";
    if (t.sig.params.some((r) => r.k === "prod")) C.PAIR_TWIN_KINDS.set(mv ? fname.slice(0, fname.lastIndexOf("$mv")) : fname, kindsOf(t.sig.params));
    if (mv) C.PAIR_TWIN_KINDS.set(fname, kindsOf([t.sig.ret]));
    C.PAIRS_REPORT.push(fname);
    registerTwin(s, t, fname, variant, h.loop.length > 0 ? [t.id] : []);
  }
  s.ins = ins;
}

function peelCursors(s: PipelineState): void {
  const { ins, twinIns, unit } = s;
  const cr = cursors(unit, [...ins.map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })), ...twinIns.map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop }))], {
    span: P.curSpan,
    end: P.idxEnd,
    head: P.curHead,
    next: P.idxNext,
    slice: P.curSlice,
    len: "string_length",
    curLen: P.curLen,
    pick: P.if,
    fn: (d, sig) => name_id("$", d) + (sig ? suffix(sig) : ""),
    local: (v) => reportLocal(v.hint),
    ...(process.env.BEND_EMIT_CUR_LOG ? { log: (l: string) => appendFileSync(process.env.BEND_EMIT_CUR_LOG!, l + "\n") } : {}),
  });
  if (C.REPORTING) for (const x of cr.notes) report("peel", name_id("$", x.def), x.text);
  const twinInOf = new Map(twinIns.map((t) => [t.id, t]));
  // Capture the loop before clearing the entry head: it moves to the cursor twin.
  const wasLoop = new Map([...cr.twins.values()].map((t) => [t.of, headOf(t.of).loop.length > 0]));
  for (const [id, body] of cr.bodies) {
    // an entry: it takes the string apart and calls its twin, which is the loop now
    const h = headOf(id);
    h.values = body;
    h.loop = [];
    const d = ins.find((x) => x.id === id) ?? twinInOf.get(id)!;
    d.body = body;
    d.loop = [];
  }
  for (const t of cr.twins.values()) {
    const h = headOf(t.of);
    const sig = suffix(t.sig);
    const fname = name_id("$", t.of) + sig;
    registerTwin(s, t, fname, (h.origin.variant ?? "") + sig, wasLoop.get(t.of) ? [t.id] : []);
  }
}

function splitSums(s: PipelineState): void {
  const { ins, twinIns, unit } = s;
  // a loop whose state is a sum: the tag and the fields as values
  const sr = sums(
    unit,
    [...ins, ...twinIns].map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
    { pick: (n) => n.$ === "Prim" && n.op === P.if, skip: (t) => t === "Maybe", fn: (d) => name_id("$", d), ...(process.env.BEND_EMIT_SUMS_LOG ? { log: (l: string) => appendFileSync(process.env.BEND_EMIT_SUMS_LOG!, l + "\n") } : {}) },
  );
  if (C.REPORTING) for (const x of sr.notes) report("sums", name_id("$", x.def), x.text);
  // The sum twin inherits the loop that the entry no longer runs.
  const wasLoop = new Map([...sr.twins.values()].map((t) => [t.of, headOf(t.of).loop.length > 0]));
  for (const [id, body] of sr.bodies) {
    const h = headOf(id);
    h.values = body;
    h.loop = [];
    const d = ins.find((x) => x.id === id) ?? twinIns.find((x) => x.id === id)!;
    d.body = body;
    d.loop = [];
  }
  for (const t of sr.twins.values()) {
    const h = headOf(t.of);
    const fname = name_id("$", t.of) + t.suffix;
    registerTwin(s, t, fname, (h.origin.variant ?? "") + t.suffix, wasLoop.get(t.of) ? [t.id] : []);
  }
}

function boundStack(s: PipelineState): void {
  const { ins, twinIns, unit } = s;
  // a call that names a small fuel: the twin that calls itself on the machine stack
  const br = bounded(
    unit,
    [...ins, ...twinIns].map((d) => ({ id: d.id, params: d.params, ret: headOf(d.id).ret, body: d.body, loop: d.loop })),
  );
  for (const [id, body] of br.bodies) {
    headOf(id).values = body;
    (ins.find((x) => x.id === id) ?? twinIns.find((x) => x.id === id)!).body = body;
  }
  for (const t of br.twins) {
    const h = headOf(t.of);
    const fname = name_id("$", t.of) + BOUNDED_SUFFIX;
    registerTwin(s, t, fname, (h.origin.variant ?? "") + BOUNDED_SUFFIX, [], { onStack: true });
    if (C.REPORTING) report("frames", name_id("$", t.of), `applied, ${t.calls} call${t.calls === 1 ? "" : "s"} that name${t.calls === 1 ? "s" : ""} its depth: a twin that calls itself on the machine stack`);
  }
}

function decideInline(s: PipelineState): void {
  const { reachableDefs, defPos, ins, twinIns, twinsOf, unit } = s;
  // Bounded twins must already be registered: onStack and definition order affect inlining.
  // a twin is declared inline as a def is, by its body's weight: it is given after its def, so a call of it from
  // a def given later can be inlined
  const at = new Map<Name, number>();
  for (const [k] of reachableDefs) for (const d of [k, ...(twinsOf.get(k) ?? [])]) at.set(d, at.size);
  const refs = new Map<Name, number>();
  const caller = new Map<Name, Name>();
  const forward = new Set<Name>();
  const calls = (from: Name, n: Node): void => {
    if (n.$ === "Call" && TWINS.has(n.def)) {
      refs.set(n.def, (refs.get(n.def) ?? 0) + 1);
      caller.set(n.def, from);
      if ((at.get(n.def) ?? 0) >= (at.get(from) ?? 0)) forward.add(n.def);
    }
    children(n).forEach((c) => calls(from, c));
  };
  for (const d of [...ins, ...twinIns]) calls(d.id, d.body);
  const refCount = new Map<Name, number>();
  const lastCaller = new Map<Name, Name>();
  for (let i = 0; i < reachableDefs.length; i++) {
    const [caller] = reachableDefs[i];
    term_any(fun_of(caller).h!, (s) => {
      if (s.$ === "Ref" && !intr_of(s.k)) {
        const j = defPos.get(s.k);
        if (j !== undefined) {
          refCount.set(s.k, (refCount.get(s.k) ?? 0) + 1);
          lastCaller.set(s.k, caller);
          const head = unit.defs.get(s.k);
          if (head && j >= i) head.noInline = true;
        }
      }
      return false;
    });
  }
  const twinInline: InlineIn[] = twinIns.map((t) => ({ id: t.id, body: t.body, loop: t.loop, refs: refs.get(t.id) ?? 0, forward: forward.has(t.id), ...(headOf(t.id).onStack ? { stack: true } : {}), ...(caller.has(t.id) ? { caller: caller.get(t.id)! } : {}) }));
  // which defs are declared inline, on the same bodies
  const inline = inlineCl(
    unit,
    [...ins.map((d): InlineIn => ({ id: d.id, body: d.body, loop: d.loop, refs: refCount.get(d.id) ?? 0, forward: headOf(d.id).noInline === true, ...(lastCaller.has(d.id) ? { caller: lastCaller.get(d.id)! } : {}) })), ...twinInline].sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0)),
    // a module of an image is counted as the unit it is when it is emitted alone
    C.IMAGE ? (d: Name) => (C.IMAGE!.mods.get(C.IMAGE!.owner.get(d) ?? "")?.defs ?? 0) > HUGE_UNIT_DEFS : reachableDefs.length > HUGE_UNIT_DEFS,
    LIMITS,
    { pick: (n) => n.$ === "Prim" && n.op === P.if, first: (n) => n.$ === "Prim" && (n.op === P.and || n.op === P.or) },
  );
  if (process.env.BEND_EMIT_INLINE_LOG)
    appendFileSync(
      process.env.BEND_EMIT_INLINE_LOG,
      twinInline.map((d) => [name_id("$", d.id), inline.size.get(d.id), inline.exp.get(d.id), inline.inline.has(d.id), inline.single.has(d.id), d.forward, d.loop.length, d.refs, inline.kept.has(d.id) ? "kept" : "", (inline.takes.get(d.id) ?? []).map((k) => name_id("$", k)).join(",")].join("\t") + "\n").join(""),
    );
  if (process.env.BEND_EMIT_INLINE_LOG) appendFileSync(process.env.BEND_EMIT_INLINE_LOG, [...inline.full].map(([k, w]) => `full\t${name_id("$", k)}\t${w}\t${inline.takes.get(k)!.length}\n`).join(""));
  if (process.env.BEND_EMIT_INLINE_LOG) appendFileSync(process.env.BEND_EMIT_INLINE_LOG, ins.map((d) => [name_id("$", d.id), inline.size.get(d.id), inline.exp.get(d.id), inline.inline.has(d.id), inline.single.has(d.id), headOf(d.id).noInline === true, d.loop.length].join("\t") + "\n").join(""));
}

function lowerMachine(s: PipelineState): void {
  const { reachableDefs, f32Defs, twinsOf, unit } = s;
  // lower every def before turning recursive calls into loops
  C.INLINE_FNS = new Set();
  C.INLINE_ALL = new Set([...unit.inline.inline, ...unit.inline.kept].map((k) => name_id("$", k)));
  const rawDefKeys = s.rawDefKeys;
  for (const [k] of reachableDefs) {
    for (const d of [k, ...(twinsOf.get(k) ?? [])]) {
      // a def is lowered for the module it is written in: the lowering keeps the text of what it binds
      if (C.IMAGE) C.IMAGE.at = C.IMAGE.owner.get(d)!;
      if (cl_def(d)) rawDefKeys.push(d);
    }
  }
  if (C.IMAGE) C.IMAGE.at = null;
  // Keep the reachability result on the original heads, after lowering has created them.
  for (const k of f32Defs) headOf(k).f32Work = true;
  reportPicks(reachableDefs.map(([k]) => k));
  reportNotes(reachableDefs.flatMap(([k]) => (C.PASS_NOTES.has(k) ? [[name_id("$", k), C.PASS_NOTES.get(k)]] : [])));
  // validation checks the machine-phase bodies
  unit.phase = "machine";
}

function checkUnit(_s: PipelineState): void {
  unitCheck();
}

function formLoops(s: PipelineState): void {
  loopsCl(s.rawDefKeys);
}

function reuseRecords(s: PipelineState): void {
  const { rawDefKeys, reachableDefs } = s;
  // An image has every def of Base, called or not: what counts for the pass is what a module's defs can reach.
  const reached = new Set<Name>();
  if (C.IMAGE) {
    const reach = (k: Name): void => {
      if (reached.has(k) || !C.FL.srcs.has(k)) return;
      reached.add(k);
      const tld = tld_of(k);
      if (fun_runs(tld)) term_any(fun_of(k).h!, (s) => (s.$ === "Ref" && !intr_of(s.k) && reach(s.k), false));
    };
    for (const k of C.FL.srcs) if (k.includes(":")) reach(k);
  }
  s.reuseTwins = reuseCells(
    rawDefKeys,
    reachableDefs.map(([k]) => k).filter((k) => !C.IMAGE || reached.has(k)),
  );
}

function markTails(s: PipelineState): void {
  // Reuse twins are machine defs too and must be marked after they are made.
  tailsCl([...s.rawDefKeys, ...s.reuseTwins.values()].map(headOf));
  unitCheck();
}

function renderDefs(s: PipelineState): void {
  const { rawDefKeys, reuseTwins, textMods, unit } = s;
  s.rawDefTexts = rawDefKeys.flatMap((k) => {
    if (C.IMAGE) C.IMAGE.at = C.IMAGE.owner.get(k)!;
    const texts = [showDef(unit, headOf(k))];
    const twin = reuseTwins.get(k);
    if (twin !== undefined) texts.push(showDef(unit, headOf(twin)));
    // A maker and its twin see the same earlier inline defs.
    if ((unit.inline.inline.has(k) || unit.inline.kept.has(k)) && !C.DUP_STUBS.has(k)) C.INLINE_FNS.add(name_id("$", k));
    if (twin !== undefined && unit.inline.inline.has(twin)) C.INLINE_FNS.add(name_id("$", twin));
    for (let i = 0; i < texts.length; i++) textMods.push(C.IMAGE?.at ?? "");
    return texts;
  });
  if (C.IMAGE) C.IMAGE.at = null;
}

export const PIPELINE: readonly { name: string; run: (s: PipelineState) => void; off?: string }[] = [
  { name: "lower-values", run: lowerValues },
  { name: "tables", run: tableTrees, off: "BEND_EMIT_TABLES" },
  { name: "loop", run: mergeLoops },
  { name: "strictness-budget", run: measureStrictnessBudget },
  { name: "sink", run: sinkArguments, off: "BEND_EMIT_SINK" },
  { name: "pairs", run: splitProducts },
  { name: "peel", run: peelCursors },
  { name: "sums", run: splitSums, off: "BEND_EMIT_SUMS" },
  { name: "frames", run: boundStack, off: "BEND_EMIT_BOUNDED" },
  { name: "inline", run: decideInline },
  { name: "lower-machine", run: lowerMachine },
  { name: "check", run: checkUnit },
  { name: "fwd/build/frames", run: formLoops },
  { name: "reuse", run: reuseRecords },
  { name: "tails", run: markTails },
  { name: "render", run: renderDefs },
];
