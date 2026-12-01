#!/usr/bin/env bun
// bun tools/coalton-step0.ts [--hub <units.json>]
// Step 0 read-only Value-IR and Host-ABI census for docs/coalton-ideas-rfc.md.
// Default mode analyzes host-app's 81-module image and the 6 benchmark cores;
// --hub analyzes all pure BendHub units from tools/hub/fetch-hub-units.ts without modifying src/.
import * as fs from "node:fs";
import * as path from "node:path";
import * as Bend from "../vendor/bend/bend2/bend.ts";
import { imageNew, isBaseData } from "../src/codegen/naming.ts";
import { CL_OPTIMIZED } from "../src/codegen/templates.ts";
import { C } from "../src/context.ts";
import { die, type Name } from "../src/emit-support.ts";
import { imageLoad, manifestRead, type Manifest } from "../src/frontend/load.ts";
import { file_book } from "../src/frontend/reach.ts";
import { done_live, isIOType, tld_of } from "../src/frontend/terms.ts";
import { children, type Def, type DefId, type Node, type TypeD } from "../src/ir/node.ts";
import { ANY, tyShow, type Ty } from "../src/ir/types.ts";
import { RUNTIME_BUILTINS, WORDS } from "../src/lower/intrinsics.ts";
import { PIPELINE, preparePipeline } from "../src/pipeline.ts";
import { file_new } from "../src/report.ts";

const WORKTREE = path.resolve(import.meta.dir, "..");
const HOST_DIR = path.resolve(WORKTREE, "../../../..");
const IMAGE_JSON = path.join(HOST_DIR, "harness/gen/IMAGE.json");
const NAMES_JSON = path.join(HOST_DIR, "harness/gen/NAMES.json");
const HARNESS_DIR = path.join(HOST_DIR, "harness");

interface TargetSpec {
  name: string;
  rel: string;
  file: string;
  isImage: boolean;
}

const TARGETS: TargetSpec[] = [
  { name: "image", rel: "harness/gen/IMAGE.json", file: IMAGE_JSON, isImage: true },
  { name: "regex", rel: "bench/regex/rx.bend", file: path.join(WORKTREE, "bench/regex/rx.bend"), isImage: false },
  { name: "json", rel: "bench/text/json/core.bend", file: path.join(WORKTREE, "bench/text/json/core.bend"), isImage: false },
  { name: "csv", rel: "bench/text/csv/core.bend", file: path.join(WORKTREE, "bench/text/csv/core.bend"), isImage: false },
  { name: "markdown", rel: "bench/text/markdown/core.bend", file: path.join(WORKTREE, "bench/text/markdown/core.bend"), isImage: false },
  { name: "hash", rel: "bench/hash/hx.bend", file: path.join(WORKTREE, "bench/hash/hx.bend"), isImage: false },
  { name: "crypto", rel: "bench/crypto/cx.bend", file: path.join(WORKTREE, "bench/crypto/cx.bend"), isImage: false },
];

type MaybeKind = "concrete-non-maybe" | "nested-maybe" | "any";
type ArgShape = "product" | "string" | "maybe-concrete" | "scalar" | "other";

interface TargetStats {
  name: string;
  reachableDefs: number;
  liveDefs: number;
  preSinkHofCalls: number;
  liveApply: number;
  liveHofCalls: number;
  polyDefs: number;
  polyCalls: number;
  polyCallsConcrete: number;
  polyArgShapes: Record<ArgShape, number>;
  topPolyHof: { id: string; calls: number; hof: number; concrete: number; shapes: string }[];
  someMake: Record<MaybeKind, number>;
  maybeMatch: Record<MaybeKind, number>;
  maybeFieldCtors: string[];
  maybePublicOuts: number;
  wrapperTypes: { id: string; inner: string; liveMakes: number; inContainers: number }[];
  wrapperLiveMakes: number;
  enumTypes: number;
  enumTypesGe3: number;
  enumLiveMakes: number;
  enumLiveMatches: number;
  topEnums: { id: string; ctors: number; matches: number }[];
  pack62Types: { id: string; bits: number; liveMakes: number }[];
  pack62LiveMakes: number;
  paramAdts: { id: string; anySlots: number; concreteMakes: number }[];
  paramConcreteMakes: number;
}

interface TargetResult {
  stats: TargetStats;
  wrappersIds: string[];
  enumIds: string[];
  paramAdtIds: string[];
}

function isProductRecord(u: typeof C.UNIT, ty: Ty): boolean {
  if (ty.k === "pair") return true;
  if (ty.k !== "adt") return false;
  const td = u.types.get(ty.id);
  if (!td || td.kind !== "data" || td.ctors.length !== 1) return false;
  const cd = u.ctors.get(td.ctors[0]!);
  return Boolean(cd && cd.fields.length >= 1);
}

function maybePayload(ty: Ty): Ty {
  if (ty.k === "adt" && ty.id === "Maybe" && ty.args.length > 0) return ty.args[ty.args.length - 1] ?? ANY;
  return ANY;
}

function classifyMaybePayload(ty: Ty): MaybeKind {
  if (ty.k === "any") return "any";
  if (ty.k === "adt" && ty.id === "Maybe") return "nested-maybe";
  return "concrete-non-maybe";
}

function classifyArgShape(u: typeof C.UNIT, ty: Ty): ArgShape {
  if (isProductRecord(u, ty)) return "product";
  if (ty.k === "string" || ty.k === "bstr") return "string";
  if (ty.k === "adt" && ty.id === "Maybe") {
    const p = maybePayload(ty);
    if (p.k !== "any" && !(p.k === "adt" && p.id === "Maybe")) return "maybe-concrete";
  }
  if (ty.k === "nat" || ty.k === "u32" || ty.k === "f32" || ty.k === "char" || ty.k === "bool") return "scalar";
  return "other";
}

function mentionsAdt(ty: Ty, id: string, seen = new Set<string>()): boolean {
  switch (ty.k) {
    case "list":
    case "array":
      return mentionsAdt(ty.e, id, seen);
    case "pair":
      return mentionsAdt(ty.a, id, seen) || mentionsAdt(ty.b, id, seen);
    case "fn":
      return ty.params.some((p) => mentionsAdt(p, id, seen)) || mentionsAdt(ty.ret, id, seen);
    case "values":
      return ty.of.some((x) => mentionsAdt(x, id, seen));
    case "adt":
      return ty.id === id || ty.args.some((a) => mentionsAdt(a, id, seen));
    default:
      return false;
  }
}

function isNonBuiltinAdt(td: TypeD): boolean {
  return !CL_OPTIMIZED[td.id] && !WORDS[td.id] && !RUNTIME_BUILTINS.has(td.id) && td.ctors.length > 0;
}

function typeReferencesSelf(u: typeof C.UNIT, startId: string, ty: Ty, visiting = new Set<string>()): boolean {
  switch (ty.k) {
    case "list":
    case "array":
      return typeReferencesSelf(u, startId, ty.e, visiting);
    case "pair":
      return typeReferencesSelf(u, startId, ty.a, visiting) || typeReferencesSelf(u, startId, ty.b, visiting);
    case "fn":
      return ty.params.some((p) => typeReferencesSelf(u, startId, p, visiting)) || typeReferencesSelf(u, startId, ty.ret, visiting);
    case "values":
      return ty.of.some((x) => typeReferencesSelf(u, startId, x, visiting));
    case "adt": {
      if (ty.id === startId) return true;
      if (ty.args.some((a) => typeReferencesSelf(u, startId, a, visiting))) return true;
      if (visiting.has(ty.id)) return false;
      visiting.add(ty.id);
      const td = u.types.get(ty.id);
      if (!td) return false;
      for (const cid of td.ctors) {
        const cd = u.ctors.get(cid);
        if (cd && cd.fields.some((f) => typeReferencesSelf(u, startId, f.ty, visiting))) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function bitWidth(ty: Ty, enumCounts: Map<string, number>): number | null {
  switch (ty.k) {
    case "bool":
      return 1;
    case "u32":
    case "char":
    case "f32":
      return 32;
    case "nat":
      return 48;
    case "adt": {
      const k = enumCounts.get(ty.id);
      return k !== undefined && k >= 2 ? Math.ceil(Math.log2(k)) : null;
    }
    default:
      return null;
  }
}

function walkNode(n: Node, fn: (node: Node) => void): void {
  fn(n);
  for (const c of children(n)) walkNode(c, fn);
}

function collectLiveDefs(u: typeof C.UNIT, roots: Name[]): Set<DefId> {
  const live = new Set<DefId>();
  const q: DefId[] = [];
  for (const r of roots) {
    if (u.defs.has(r) && !live.has(r)) {
      live.add(r);
      q.push(r);
    }
  }
  while (q.length > 0) {
    const id = q.pop()!;
    const d = u.defs.get(id);
    if (!d?.values) continue;
    walkNode(d.values, (n) => {
      if (n.$ === "Call" && u.defs.has(n.def) && !live.has(n.def)) {
        live.add(n.def);
        q.push(n.def);
      }
    });
  }
  return live;
}

async function analyzeTarget(spec: TargetSpec): Promise<TargetResult> {
  C.ARENA = false;
  C.DEBUG = false;
  C.ARENA_REPORT = [];
  C.REPORT = [];
  C.REPORTING = false;

  const image: Manifest | null = spec.isImage ? manifestRead(spec.file) : null;
  const fullPath = path.resolve(spec.file);
  C.ROOT_DIR = path.dirname(fullPath);
  C.ROOT_FILE = fullPath;
  C.RUNTIME_PKG = image ? image.runtime : null;

  const book = Bend.book_nil();
  const seen = new Map<string, string | null>();
  try {
    if (image) await imageLoad(book, image, seen);
    else await Bend.book_load(book, fullPath, "", seen);
    Bend.book_valid(book, 0);
  } catch (e: unknown) {
    if (e && typeof e === "object" && (e as { $?: string }).$ === "Err") throw new Error(Bend.err_show(e as Bend.Err));
    throw e;
  }
  if (book.hols > 0) die(`${book.hols} TODO(s) found in ${spec.rel}`);

  C.FL = file_new(book);
  C.IMAGE = image ? imageNew(image.base.package, image.modules) : null;

  try {
    const outs = [...new Set(C.FL.book.order)].filter((k) => {
      const t = tld_of(k);
      if (!done_live(t) || t.b || t.x !== 0) return false;
      return !isIOType(t.T);
    });
    const entryRoots = image ? outs : outs.filter((k) => !k.includes(":"));
    if (image) {
      for (const k of Object.keys(C.FL.book.tlds)) {
        const t = C.FL.book.tlds[k];
        if (t?.$ === "ADT" && t.c.length > 0 && isBaseData(k, "type")) C.FL.usedAdts.add(k);
      }
    }
    for (const k of C.FL.book.order) {
      const t = tld_of(k);
      if (t?.$ === "ADT" && !t.b && (image || !k.includes(":"))) {
        for (const c of t.c) if (!CL_OPTIMIZED[k] && !WORDS[k]) C.FL.usedCtrs.add(c.k);
      }
    }

    file_book(entryRoots);
    const state = preparePipeline(true);

    for (const stage of PIPELINE.slice(0, 3)) {
      if (stage.off !== undefined && process.env[stage.off] === "0") continue;
      stage.run(state);
    }

    let preSinkHofCalls = 0;
    for (const [k] of state.reachableDefs) {
      const d = state.unit.defs.get(k);
      if (!d?.values) continue;
      walkNode(d.values, (n) => {
        if (n.$ === "Call" && n.args.some((a) => a.$ === "Lam" || a.ty.k === "fn")) preSinkHofCalls++;
      });
    }

    for (const stage of PIPELINE.slice(3, 9)) {
      if (stage.off !== undefined && process.env[stage.off] === "0") continue;
      stage.run(state);
    }

    const u = state.unit;
    const liveDefs = collectLiveDefs(u, entryRoots);

    const touchedAdts = new Set<string>();
    const touchTy = (ty: Ty): void => {
      switch (ty.k) {
        case "list":
        case "array":
          return touchTy(ty.e);
        case "pair":
          touchTy(ty.a);
          return touchTy(ty.b);
        case "fn":
          ty.params.forEach(touchTy);
          return touchTy(ty.ret);
        case "values":
          ty.of.forEach(touchTy);
          return;
        case "adt":
          touchedAdts.add(ty.id);
          ty.args.forEach(touchTy);
      }
    };
    for (const r of entryRoots) {
      const d = u.defs.get(r);
      if (d) {
        d.params.forEach((p) => touchTy(p.v.ty));
        touchTy(d.ret);
      }
    }
    for (const id of liveDefs) {
      const d = u.defs.get(id)!;
      d.params.forEach((p) => touchTy(p.v.ty));
      touchTy(d.ret);
      if (d.values) {
        walkNode(d.values, (n) => {
          touchTy(n.ty);
          if (n.$ === "Make") {
            const cd = u.ctors.get(n.ctor);
            if (cd) touchedAdts.add(cd.type);
          } else if (n.$ === "Match") {
            for (const a of n.arms) {
              if (a.pat.k === "ctor") {
                const cd = u.ctors.get(a.pat.ctor);
                if (cd) touchedAdts.add(cd.type);
              }
            }
          }
        });
      }
    }

    const enumCounts = new Map<string, number>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.ctors.length < 2) continue;
      if (td.ctors.every((cid) => (u.ctors.get(cid)?.fields.length ?? 1) === 0)) enumCounts.set(td.id, td.ctors.length);
    }

    const wrapperMap = new Map<string, { inner: string; ctor: string; liveMakes: number; inContainers: number }>();
    const wrapperByCtor = new Map<string, string>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.kind !== "data" || td.ctors.length !== 1) continue;
      const cd = u.ctors.get(td.ctors[0]!);
      if (!cd || cd.fields.length !== 1 || typeReferencesSelf(u, td.id, cd.fields[0]!.ty)) continue;
      wrapperMap.set(td.id, { inner: tyShow(cd.fields[0]!.ty), ctor: cd.id, liveMakes: 0, inContainers: 0 });
      wrapperByCtor.set(cd.id, td.id);
    }

    const pack62Map = new Map<string, { bits: number; ctor: string; liveMakes: number }>();
    const pack62ByCtor = new Map<string, string>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.kind !== "data" || td.ctors.length !== 1) continue;
      const cd = u.ctors.get(td.ctors[0]!);
      if (!cd || cd.fields.length < 2) continue;
      let bits = 0;
      let ok = true;
      for (const f of cd.fields) {
        const w = bitWidth(f.ty, enumCounts);
        if (w === null) {
          ok = false;
          break;
        }
        bits += w;
      }
      if (ok && bits <= 62) {
        pack62Map.set(td.id, { bits, ctor: cd.id, liveMakes: 0 });
        pack62ByCtor.set(cd.id, td.id);
      }
    }

    const paramAdtMap = new Map<string, { anySlots: number; concreteMakes: number }>();
    const paramByCtor = new Map<string, string>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.id === "Maybe" || td.params === 0) continue;
      let anySlots = 0;
      for (const cid of td.ctors) {
        const cd = u.ctors.get(cid);
        if (cd) for (const f of cd.fields) if (f.ty.k === "any") anySlots++;
      }
      if (anySlots > 0) {
        paramAdtMap.set(td.id, { anySlots, concreteMakes: 0 });
        for (const cid of td.ctors) paramByCtor.set(cid, td.id);
      }
    }

    const maybeFieldCtors: string[] = [];
    for (const cd of u.ctors.values()) {
      if (!touchedAdts.has(cd.type) || CL_OPTIMIZED[cd.type] || WORDS[cd.type] || RUNTIME_BUILTINS.has(cd.type)) continue;
      if (cd.fields.some((f) => mentionsAdt(f.ty, "Maybe"))) maybeFieldCtors.push(cd.id);
      for (const f of cd.fields) {
        for (const [wid, winfo] of wrapperMap) if (mentionsAdt(f.ty, wid)) winfo.inContainers++;
      }
    }

    let liveApply = 0;
    let liveHofCalls = 0;
    let polyCalls = 0;
    let polyCallsConcrete = 0;
    const polyArgShapes: Record<ArgShape, number> = { product: 0, string: 0, "maybe-concrete": 0, scalar: 0, other: 0 };
    const someMake: Record<MaybeKind, number> = { "concrete-non-maybe": 0, "nested-maybe": 0, any: 0 };
    const maybeMatch: Record<MaybeKind, number> = { "concrete-non-maybe": 0, "nested-maybe": 0, any: 0 };
    const enumMakes = new Map<string, number>();
    const enumMatches = new Map<string, number>();
    const polyDefTargets = new Set<string>();
    const topMap = new Map<string, { calls: number; hof: number; concrete: number; shapes: Set<string> }>();

    const isRootPoly = (defId: DefId): { root: DefId; def: Def; poly: boolean } => {
      const root = state.rootOf.get(defId) ?? defId;
      const rd = u.defs.get(root) ?? u.defs.get(defId)!;
      return { root, def: rd, poly: rd.params.some((p) => p.v.ty.k === "any") || rd.ret.k === "any" };
    };

    for (const id of liveDefs) {
      const d = u.defs.get(id)!;
      if (!d.values) continue;
      walkNode(d.values, (n) => {
        if (n.$ === "Apply") liveApply++;
        if (n.$ === "Call") {
          const isHof = n.args.some((a) => a.$ === "Lam" || a.ty.k === "fn");
          if (isHof) liveHofCalls++;
          const info = isRootPoly(n.def);
          if (info.poly) {
            polyDefTargets.add(info.root);
            polyCalls++;
            const callee = u.defs.get(n.def);
            let hasConcrete = false;
            const shapes = new Set<string>();
            if (callee) {
              for (let i = 0; i < n.args.length && i < callee.params.length; i++) {
                if (callee.params[i]!.v.ty.k === "any" && n.args[i]!.ty.k !== "any") {
                  hasConcrete = true;
                  const sh = classifyArgShape(u, n.args[i]!.ty);
                  polyArgShapes[sh]++;
                  shapes.add(sh);
                }
              }
            }
            if (hasConcrete) polyCallsConcrete++;
            if (hasConcrete || isHof) {
              const cur = topMap.get(info.root) ?? { calls: 0, hof: 0, concrete: 0, shapes: new Set<string>() };
              cur.calls++;
              if (isHof) cur.hof++;
              if (hasConcrete) cur.concrete++;
              for (const s of shapes) cur.shapes.add(s);
              topMap.set(info.root, cur);
            }
          } else if (isHof) {
            const cur = topMap.get(info.root) ?? { calls: 0, hof: 0, concrete: 0, shapes: new Set<string>() };
            cur.calls++;
            cur.hof++;
            topMap.set(info.root, cur);
          }
        } else if (n.$ === "Make") {
          if (n.ctor === "Some" && n.args.length >= 1) someMake[classifyMaybePayload(n.args[0]!.ty)]++;
          const wid = wrapperByCtor.get(n.ctor);
          if (wid) wrapperMap.get(wid)!.liveMakes++;
          const pid = pack62ByCtor.get(n.ctor);
          if (pid) pack62Map.get(pid)!.liveMakes++;
          const padt = paramByCtor.get(n.ctor);
          if (padt && n.ty.k === "adt" && n.ty.args.some((a) => a.k !== "any")) paramAdtMap.get(padt)!.concreteMakes++;
          const cd = u.ctors.get(n.ctor);
          if (cd && enumCounts.has(cd.type)) enumMakes.set(cd.type, (enumMakes.get(cd.type) ?? 0) + 1);
        } else if (n.$ === "Match") {
          const ctors = n.arms.map((a) => (a.pat.k === "ctor" ? a.pat.ctor : null)).filter((x): x is string => x !== null);
          if (ctors.some((c) => c === "None" || c === "Some")) {
            maybeMatch[classifyMaybePayload(maybePayload(n.on.ty))]++;
          } else if (ctors.length > 0) {
            const cd = u.ctors.get(ctors[0]!);
            if (cd && enumCounts.has(cd.type)) enumMatches.set(cd.type, (enumMatches.get(cd.type) ?? 0) + 1);
          }
        }
      });
    }

    let maybePublicOuts = 0;
    for (const r of entryRoots) {
      const d = u.defs.get(r);
      if (d && (d.params.some((p) => mentionsAdt(p.v.ty, "Maybe")) || mentionsAdt(d.ret, "Maybe"))) maybePublicOuts++;
    }

    const wrapperTypes = [...wrapperMap.entries()].map(([id, w]) => ({ id, inner: w.inner, liveMakes: w.liveMakes, inContainers: w.inContainers })).sort((a, b) => b.liveMakes - a.liveMakes || b.inContainers - a.inContainers);
    const pack62Types = [...pack62Map.entries()].map(([id, p]) => ({ id, bits: p.bits, liveMakes: p.liveMakes })).sort((a, b) => b.liveMakes - a.liveMakes);
    const paramAdts = [...paramAdtMap.entries()].map(([id, p]) => ({ id, anySlots: p.anySlots, concreteMakes: p.concreteMakes })).sort((a, b) => b.concreteMakes - a.concreteMakes);
    const topEnums = [...enumCounts.entries()]
      .map(([id, ctors]) => ({ id, ctors, matches: enumMatches.get(id) ?? 0 }))
      .sort((a, b) => b.matches - a.matches || b.ctors - a.ctors)
      .slice(0, 10);
    const topPolyHof = [...topMap.entries()]
      .map(([id, v]) => ({ id, calls: v.calls, hof: v.hof, concrete: v.concrete, shapes: [...v.shapes].join(",") || "-" }))
      .sort((a, b) => b.calls - a.calls)
      .slice(0, 10);

    return {
      stats: {
        name: spec.name,
        reachableDefs: state.reachableDefs.length,
        liveDefs: liveDefs.size,
        preSinkHofCalls,
        liveApply,
        liveHofCalls,
        polyDefs: polyDefTargets.size,
        polyCalls,
        polyCallsConcrete,
        polyArgShapes,
        topPolyHof,
        someMake,
        maybeMatch,
        maybeFieldCtors,
        maybePublicOuts,
        wrapperTypes,
        wrapperLiveMakes: wrapperTypes.reduce((s, w) => s + w.liveMakes, 0),
        enumTypes: enumCounts.size,
        enumTypesGe3: [...enumCounts.values()].filter((k) => k >= 3).length,
        enumLiveMakes: [...enumMakes.values()].reduce((s, n) => s + n, 0),
        enumLiveMatches: [...enumMatches.values()].reduce((s, n) => s + n, 0),
        topEnums,
        pack62Types,
        pack62LiveMakes: pack62Types.reduce((s, p) => s + p.liveMakes, 0),
        paramAdts,
        paramConcreteMakes: paramAdts.reduce((s, p) => s + p.concreteMakes, 0),
      },
      wrappersIds: wrapperTypes.map((w) => w.id),
      enumIds: [...enumCounts.keys()],
      paramAdtIds: paramAdts.map((p) => p.id),
    };
  } finally {
    C.IMAGE = null;
    C.RUNTIME_PKG = null;
  }
}

interface NamesJson {
  modules: { id: string; package: string; ctors: Record<string, string>; types: Record<string, string> }[];
}

function collectLispFiles(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (p === path.join(HARNESS_DIR, "gen")) continue;
      collectLispFiles(p, out);
    } else if (ent.isFile() && ent.name.endsWith(".lisp")) {
      out.push(p);
    }
  }
  return out;
}

function scanHostAbi(wrappersIds: string[], enumIds: string[], paramAdtIds: string[]): void {
  if (!fs.existsSync(NAMES_JSON) || !fs.existsSync(HARNESS_DIR)) return;
  const names = JSON.parse(fs.readFileSync(NAMES_JSON, "utf8")) as NamesJson;
  const lispFiles = collectLispFiles(HARNESS_DIR);
  const texts = lispFiles.map((f) => ({ file: path.relative(HOST_DIR, f), text: fs.readFileSync(f, "utf8") }));

  const countTerm = (re: RegExp): { hits: number; files: string[] } => {
    let hits = 0;
    const files: string[] = [];
    for (const t of texts) {
      const m = t.text.match(re);
      if (m && m.length > 0) {
        hits += m.length;
        files.push(`${t.file}(${m.length})`);
      }
    }
    return { hits, files };
  };

  console.log("\n=== Host ABI Scan (host-app/harness/**/*.lisp, excluding harness/gen) ===");
  console.log(`Scanned ${lispFiles.length} hand-written Lisp files.`);
  for (const sym of ["bend-some-p", "bend-some-value", "make-bend-some", "bend-none-p", "none-p", "\\+none\\+", "\\bbend-some\\b"]) {
    const r = countTerm(new RegExp(sym, "g"));
    console.log(`  Maybe sym ${sym.padEnd(18)}: ${String(r.hits).padStart(4)} hits  ${r.files.slice(0, 6).join(", ")}${r.files.length > 6 ? ", ..." : ""}`);
  }

  const checkAdtGroup = (label: string, adtIds: string[]): void => {
    const referenced: string[] = [];
    for (const id of adtIds) {
      const colon = id.indexOf(":");
      const mod = colon < 0 ? "base" : id.slice(0, colon);
      const bare = colon < 0 ? id : id.slice(colon + 1);
      const m = names.modules.find((x) => x.id === mod);
      if (!m) continue;
      const tSym = m.types[bare];
      const ctorSyms = Object.entries(m.ctors)
        .filter(([ck]) => ck === bare || ck.startsWith(bare + "."))
        .map(([, v]) => v);
      const pats = new Set<string>();
      if (tSym) pats.add(tSym);
      for (const cs of ctorSyms) {
        pats.add(cs);
        pats.add(`make-${cs}`);
        pats.add(`${cs}-p`);
        pats.add(`+${cs}+`);
      }
      if (pats.size === 0) continue;
      const esc = [...pats].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const re = new RegExp(`(?<![A-Za-z0-9_-])(?:${esc.join("|")})(?![A-Za-z0-9_-])`, "g");
      let hits = 0;
      for (const t of texts) {
        const ms = t.text.match(re);
        if (ms) hits += ms.length;
      }
      if (hits > 0) referenced.push(`${id} (${hits})`);
    }
    console.log(`  ${label}: ${referenced.length}/${adtIds.length} touched in harness/*.lisp -> ${referenced.slice(0, 12).join(", ")}`);
  };

  checkAdtGroup("Candidate 2b (1-field Data wrappers)", wrappersIds);
  checkAdtGroup("Candidate 2c (fieldless enums)", enumIds);
  checkAdtGroup("Candidate 3 (parameterized ADTs)", paramAdtIds);
}

async function main(): Promise<void> {
  const all: TargetStats[] = [];
  let imageExtra: { wrappersIds: string[]; enumIds: string[]; paramAdtIds: string[] } | null = null;
  for (const spec of TARGETS) {
    if (!fs.existsSync(spec.file)) {
      console.error(`skip missing target: ${spec.rel}`);
      continue;
    }
    const res = await analyzeTarget(spec);
    all.push(res.stats);
    if (spec.name === "image") imageExtra = { wrappersIds: res.wrappersIds, enumIds: res.enumIds, paramAdtIds: res.paramAdtIds };
  }

  console.log("=== Step 0 Value-IR Census (post-pass live Value IR) ===");
  console.log(["target", "reachDefs", "liveDefs", "preHof", "liveHof", "liveApply", "polyDefs", "polyCalls", "polyConc", "someConc", "someAny", "matConc", "matAny", "wrapMakes", "enumMat", "pack62", "paramMakes"].join("\t"));
  for (const s of all) {
    console.log(
      [
        s.name,
        s.reachableDefs,
        s.liveDefs,
        s.preSinkHofCalls,
        s.liveHofCalls,
        s.liveApply,
        s.polyDefs,
        s.polyCalls,
        s.polyCallsConcrete,
        s.someMake["concrete-non-maybe"],
        s.someMake.any,
        s.maybeMatch["concrete-non-maybe"],
        s.maybeMatch.any,
        s.wrapperLiveMakes,
        s.enumLiveMatches,
        s.pack62LiveMakes,
        s.paramConcreteMakes,
      ].join("\t"),
    );
  }

  for (const s of all) {
    console.log(`\n--- ${s.name} details ---`);
    console.log(`  polyArgShapes: ${JSON.stringify(s.polyArgShapes)}`);
    console.log(`  Some Make: ${JSON.stringify(s.someMake)} | Maybe Match: ${JSON.stringify(s.maybeMatch)} | publicOutsWithMaybe: ${s.maybePublicOuts}`);
    console.log(`  Ctors storing Maybe (${s.maybeFieldCtors.length}): ${s.maybeFieldCtors.slice(0, 15).join(", ")}${s.maybeFieldCtors.length > 15 ? ", ..." : ""}`);
    console.log(
      `  1-field Data wrappers (${s.wrapperTypes.length}, liveMakes=${s.wrapperLiveMakes}): ${s.wrapperTypes
        .slice(0, 8)
        .map((w) => `${w.id}(${w.inner},makes=${w.liveMakes},ctr=${w.inContainers})`)
        .join(", ")}`,
    );
    console.log(
      `  Fieldless enums (${s.enumTypes}, >=3:${s.enumTypesGe3}, makes=${s.enumLiveMakes}, matches=${s.enumLiveMatches}): ${s.topEnums
        .slice(0, 8)
        .map((e) => `${e.id}(k=${e.ctors},m=${e.matches})`)
        .join(", ")}`,
    );
    console.log(
      `  <=62-bit multi-field Data (${s.pack62Types.length}, liveMakes=${s.pack62LiveMakes}): ${s.pack62Types
        .slice(0, 8)
        .map((p) => `${p.id}(${p.bits}b,makes=${p.liveMakes})`)
        .join(", ")}`,
    );
    console.log(
      `  Parameterized ADTs w/ any slots (${s.paramAdts.length}, concreteMakes=${s.paramConcreteMakes}): ${s.paramAdts
        .slice(0, 8)
        .map((p) => `${p.id}(any=${p.anySlots},makes=${p.concreteMakes})`)
        .join(", ")}`,
    );
    console.log(`  Top poly/HOF targets: ${s.topPolyHof.map((t) => `${t.id}[c=${t.calls},hof=${t.hof},conc=${t.concrete},${t.shapes}]`).join(" | ")}`);
  }

  if (imageExtra) scanHostAbi(imageExtra.wrappersIds, imageExtra.enumIds, imageExtra.paramAdtIds);
}

// ---- BendHub Whole-Ecosystem Distinct Census (--hub / --hub-worker) ----

interface HubUnit {
  pkg: string;
  version: string;
  hash: string;
  file: string;
  fullPath?: string;
  isSpec: boolean;
}

interface HubManifest {
  libDir?: string;
  packages: Record<string, { name: string; version: string }>;
  units: HubUnit[];
}

interface FileBucket {
  canonFile: string;
  fromRootUnit: boolean;
  fromOwnPkg: boolean;
  isSpec: boolean;
  pkg: string;
  reachDefs: number;
  liveDefs: number;
  preHof: number;
  liveHof: number;
  liveApply: number;
  polyDefsDefined: number;
  polyCalls: number;
  polyCallsConcrete: number;
  polyArgShapes: Record<ArgShape, number>;
  someMake: Record<MaybeKind, number>;
  maybeMatch: Record<MaybeKind, number>;
  maybeFieldCtors: string[];
  wrapperTypes: { key: string; inner: string; liveMakes: number; inContainers: number }[];
  enumTypes: { key: string; ctors: number; liveMakes: number; liveMatches: number }[];
  pack62Types: { key: string; bits: number; liveMakes: number }[];
  paramAdts: { key: string; anySlots: number; concreteMakes: number }[];
  paramConcreteMakesAll: number;
  polyTargets: Record<string, { calls: number; hof: number; concrete: number; shapes: string[] }>;
}

interface WorkerOut {
  outcomes: { pkg: string; file: string; status: "ok" | "bend_fail" | "emit_refused" | "timeout"; err?: string }[];
  buckets: FileBucket[];
}

type HubUnitResult = { status: "ok" | "bend_fail" | "emit_refused"; err?: string; buckets: FileBucket[] };

function emptyBucket(canonFile: string, fromRootUnit: boolean, fromOwnPkg: boolean, isSpec: boolean, pkg: string): FileBucket {
  return {
    canonFile,
    fromRootUnit,
    fromOwnPkg,
    isSpec,
    pkg,
    reachDefs: 0,
    liveDefs: 0,
    preHof: 0,
    liveHof: 0,
    liveApply: 0,
    polyDefsDefined: 0,
    polyCalls: 0,
    polyCallsConcrete: 0,
    polyArgShapes: { product: 0, string: 0, "maybe-concrete": 0, scalar: 0, other: 0 },
    someMake: { "concrete-non-maybe": 0, "nested-maybe": 0, any: 0 },
    maybeMatch: { "concrete-non-maybe": 0, "nested-maybe": 0, any: 0 },
    maybeFieldCtors: [],
    wrapperTypes: [],
    enumTypes: [],
    pack62Types: [],
    paramAdts: [],
    paramConcreteMakesAll: 0,
    polyTargets: {},
  };
}

function resolveLibDir(manifestPath: string, manifest: HubManifest): string {
  return manifest.libDir ? path.resolve(manifest.libDir) : path.join(path.dirname(path.resolve(manifestPath)), "lib");
}

async function analyzeHubUnit(unit: HubUnit, libDirReal: string): Promise<HubUnitResult> {
  C.ARENA = false;
  C.DEBUG = false;
  C.ARENA_REPORT = [];
  C.REPORT = [];
  C.REPORTING = false;
  C.IMAGE = null;
  C.RUNTIME_PKG = null;

  const fullPath = path.resolve(unit.fullPath ?? path.join(libDirReal, unit.hash, unit.file));
  const realFull = fs.realpathSync(fullPath);
  C.ROOT_DIR = path.dirname(fullPath);
  C.ROOT_FILE = fullPath;

  const book = Bend.book_nil();
  const seen = new Map<string, string | null>();
  try {
    await Bend.book_load(book, fullPath, "", seen);
    Bend.book_valid(book, 0);
  } catch (e: unknown) {
    if (e && typeof e === "object" && (e as { $?: string }).$ === "Err") {
      return { status: "bend_fail", err: Bend.err_show(e as Bend.Err).split("\n")[0], buckets: [] };
    }
    return { status: "emit_refused", err: e instanceof Error ? e.message : String(e), buckets: [] };
  }
  if (book.hols > 0) return { status: "emit_refused", err: `${book.hols} TODO(s)`, buckets: [] };

  C.FL = file_new(book);
  try {
    const outs = [...new Set(C.FL.book.order)].filter((k) => {
      const t = tld_of(k);
      if (!done_live(t) || t.b || t.x !== 0) return false;
      return !isIOType(t.T);
    });
    const entryRoots = outs.filter((k) => !k.includes(":"));
    for (const k of C.FL.book.order) {
      const t = tld_of(k);
      if (t?.$ === "ADT" && !t.b && !k.includes(":")) {
        for (const c of t.c) if (!CL_OPTIMIZED[k] && !WORDS[k]) C.FL.usedCtrs.add(c.k);
      }
    }

    file_book(entryRoots);
    const state = preparePipeline(true);
    for (const stage of PIPELINE.slice(0, 3)) {
      if (stage.off !== undefined && process.env[stage.off] === "0") continue;
      stage.run(state);
    }

    const nsFile = new Map<string, string>();
    for (const [f, ns] of seen) if (f !== Bend.BASE_BEND && ns !== null) nsFile.set(ns, fs.realpathSync(f));
    const unitCanon = path.relative(libDirReal, realFull);

    const canonOfAbs = (abs: string): string => {
      const rel = path.relative(libDirReal, abs);
      return rel.startsWith("..") ? unitCanon : rel;
    };

    const nonTmplOwner = (defId: DefId): string | null => {
      const root = state.rootOf.get(defId) ?? defId;
      if (root.includes("~")) return null;
      const tld = tld_of(root);
      if (tld?.b === true) return "Base";
      const ns = tld?.$ === "Def" ? (tld.m ?? "") : "";
      const abs = ns === "" ? realFull : (nsFile.get(ns) ?? realFull);
      return canonOfAbs(abs);
    };

    const preHofByDef = new Map<DefId, number>();
    for (const [k] of state.reachableDefs) {
      const d = state.unit.defs.get(k);
      if (!d?.values) continue;
      let cnt = 0;
      walkNode(d.values, (n) => {
        if (n.$ === "Call" && n.args.some((a) => a.$ === "Lam" || a.ty.k === "fn")) cnt++;
      });
      preHofByDef.set(k, cnt);
    }

    for (const stage of PIPELINE.slice(3, 9)) {
      if (stage.off !== undefined && process.env[stage.off] === "0") continue;
      stage.run(state);
    }

    const u = state.unit;
    const liveDefs = collectLiveDefs(u, entryRoots);

    const defOwner = new Map<DefId, string>();
    for (const id of u.defs.keys()) {
      const own = nonTmplOwner(id);
      if (own !== null) defOwner.set(id, own);
    }
    const q: DefId[] = [...defOwner.entries()].filter(([, own]) => own !== "Base").map(([id]) => id);
    while (q.length > 0) {
      const id = q.shift()!;
      const own = defOwner.get(id)!;
      const d = u.defs.get(id);
      if (!d?.values) continue;
      walkNode(d.values, (n) => {
        if (n.$ === "Call" && u.defs.has(n.def) && !defOwner.has(n.def)) {
          defOwner.set(n.def, own);
          q.push(n.def);
        }
      });
    }

    const ownerOfDef = (defId: DefId): string => {
      const o = defOwner.get(defId);
      if (o) return o;
      const root = state.rootOf.get(defId) ?? defId;
      const base = root.includes("~") ? root.slice(0, root.indexOf("~")) : root;
      const tld = tld_of(base);
      if (!root.includes("~") && tld?.b === true) return "Base";
      return unitCanon;
    };

    const ownerOfAdt = (adtId: string): string => {
      const tld = tld_of(adtId);
      if (tld?.b === true) return "Base";
      const colon = adtId.lastIndexOf(":");
      const ns = colon < 0 ? "" : adtId.slice(0, colon);
      const abs = ns === "" ? realFull : (nsFile.get(ns) ?? realFull);
      return canonOfAbs(abs);
    };

    const bareKeyOfDef = (defId: DefId): string => {
      const root = state.rootOf.get(defId) ?? defId;
      const base = root.includes("~") ? root.slice(0, root.indexOf("~")) : root;
      const tld = tld_of(base);
      if (tld?.b === true) return base;
      const own = ownerOfDef(root);
      const colon = base.lastIndexOf(":");
      const bare = colon < 0 ? base : base.slice(colon + 1);
      return `${own}::${bare}`;
    };

    const bareKeyOfAdt = (adtId: string): string => {
      const own = ownerOfAdt(adtId);
      if (own === "Base") return adtId;
      const colon = adtId.lastIndexOf(":");
      const bare = colon < 0 ? adtId : adtId.slice(colon + 1);
      return `${own}::${bare}`;
    };

    const buckets = new Map<string, FileBucket>();
    const getBucket = (canonFile: string): FileBucket => {
      let b = buckets.get(canonFile);
      if (!b) {
        const hash = canonFile.split("/")[0] ?? "";
        const relParts = canonFile.split("/").slice(1, -1);
        const fromOwn = hash === unit.hash;
        const fromRoot = canonFile === unitCanon;
        const spec = relParts.includes("spec") || (fromOwn && unit.isSpec);
        b = emptyBucket(canonFile, fromRoot, fromOwn, spec, unit.pkg);
        buckets.set(canonFile, b);
      }
      return b;
    };

    getBucket(unitCanon);

    for (const [k] of state.reachableDefs) {
      const own = ownerOfDef(k);
      if (own === "Base") continue;
      const b = getBucket(own);
      b.reachDefs++;
      b.preHof += preHofByDef.get(k) ?? 0;
    }

    const touchedAdts = new Set<string>();
    const touchTy = (ty: Ty): void => {
      switch (ty.k) {
        case "list":
        case "array":
          return touchTy(ty.e);
        case "pair":
          touchTy(ty.a);
          return touchTy(ty.b);
        case "fn":
          ty.params.forEach(touchTy);
          return touchTy(ty.ret);
        case "values":
          ty.of.forEach(touchTy);
          return;
        case "adt":
          touchedAdts.add(ty.id);
          ty.args.forEach(touchTy);
      }
    };
    for (const id of liveDefs) {
      const d = u.defs.get(id)!;
      d.params.forEach((p) => touchTy(p.v.ty));
      touchTy(d.ret);
      if (d.values) {
        walkNode(d.values, (n) => {
          touchTy(n.ty);
          if (n.$ === "Make") {
            const cd = u.ctors.get(n.ctor);
            if (cd) touchedAdts.add(cd.type);
          } else if (n.$ === "Match") {
            for (const a of n.arms) {
              if (a.pat.k === "ctor") {
                const cd = u.ctors.get(a.pat.ctor);
                if (cd) touchedAdts.add(cd.type);
              }
            }
          }
        });
      }
    }

    const enumCounts = new Map<string, number>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.ctors.length < 2) continue;
      if (td.ctors.every((cid) => (u.ctors.get(cid)?.fields.length ?? 1) === 0)) enumCounts.set(td.id, td.ctors.length);
    }

    const wrapperMap = new Map<string, { inner: string; ctor: string; liveMakes: number; inContainers: number }>();
    const wrapperByCtor = new Map<string, string>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.kind !== "data" || td.ctors.length !== 1) continue;
      const cd = u.ctors.get(td.ctors[0]!);
      if (!cd || cd.fields.length !== 1 || typeReferencesSelf(u, td.id, cd.fields[0]!.ty)) continue;
      wrapperMap.set(td.id, { inner: tyShow(cd.fields[0]!.ty), ctor: cd.id, liveMakes: 0, inContainers: 0 });
      wrapperByCtor.set(cd.id, td.id);
    }

    const pack62Map = new Map<string, { bits: number; ctor: string; liveMakes: number }>();
    const pack62ByCtor = new Map<string, string>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.kind !== "data" || td.ctors.length !== 1) continue;
      const cd = u.ctors.get(td.ctors[0]!);
      if (!cd || cd.fields.length < 2) continue;
      let bits = 0;
      let ok = true;
      for (const f of cd.fields) {
        const w = bitWidth(f.ty, enumCounts);
        if (w === null) {
          ok = false;
          break;
        }
        bits += w;
      }
      if (ok && bits <= 62) {
        pack62Map.set(td.id, { bits, ctor: cd.id, liveMakes: 0 });
        pack62ByCtor.set(cd.id, td.id);
      }
    }

    const paramAdtMap = new Map<string, { anySlots: number; concreteMakes: number }>();
    const paramByCtor = new Map<string, string>();
    for (const td of u.types.values()) {
      if (!touchedAdts.has(td.id) || !isNonBuiltinAdt(td) || td.id === "Maybe" || td.params === 0) continue;
      let anySlots = 0;
      for (const cid of td.ctors) {
        const cd = u.ctors.get(cid);
        if (cd) for (const f of cd.fields) if (f.ty.k === "any") anySlots++;
      }
      if (anySlots > 0) {
        paramAdtMap.set(td.id, { anySlots, concreteMakes: 0 });
        for (const cid of td.ctors) paramByCtor.set(cid, td.id);
      }
    }

    for (const cd of u.ctors.values()) {
      if (!touchedAdts.has(cd.type) || CL_OPTIMIZED[cd.type] || WORDS[cd.type] || RUNTIME_BUILTINS.has(cd.type)) continue;
      const own = ownerOfAdt(cd.type);
      if (own !== "Base" && cd.fields.some((f) => mentionsAdt(f.ty, "Maybe"))) getBucket(own).maybeFieldCtors.push(bareKeyOfAdt(cd.id));
      for (const f of cd.fields) {
        for (const [wid, winfo] of wrapperMap) if (mentionsAdt(f.ty, wid)) winfo.inContainers++;
      }
    }

    const enumMakes = new Map<string, number>();
    const enumMatches = new Map<string, number>();
    const polyDefsInFile = new Map<string, Set<string>>();

    for (const id of liveDefs) {
      const own = ownerOfDef(id);
      if (own === "Base") continue;
      const b = getBucket(own);
      b.liveDefs++;
      const d = u.defs.get(id)!;
      if (!d.values) continue;

      walkNode(d.values, (n) => {
        if (n.$ === "Apply") b.liveApply++;
        if (n.$ === "Call") {
          const isHof = n.args.some((a) => a.$ === "Lam" || a.ty.k === "fn");
          if (isHof) b.liveHof++;
          const root = state.rootOf.get(n.def) ?? n.def;
          const rd = u.defs.get(root) ?? u.defs.get(n.def);
          const isPoly = Boolean(rd && (rd.params.some((p) => p.v.ty.k === "any") || rd.ret.k === "any"));
          if (isPoly) {
            const targetKey = bareKeyOfDef(root);
            const targetOwner = ownerOfDef(root);
            if (targetOwner !== "Base") {
              const s = polyDefsInFile.get(targetOwner) ?? new Set<string>();
              s.add(targetKey);
              polyDefsInFile.set(targetOwner, s);
            }
            b.polyCalls++;
            const callee = u.defs.get(n.def);
            let hasConcrete = false;
            const shapes = new Set<string>();
            if (callee) {
              for (let i = 0; i < n.args.length && i < callee.params.length; i++) {
                if (callee.params[i]!.v.ty.k === "any" && n.args[i]!.ty.k !== "any") {
                  hasConcrete = true;
                  const sh = classifyArgShape(u, n.args[i]!.ty);
                  b.polyArgShapes[sh]++;
                  shapes.add(sh);
                }
              }
            }
            if (hasConcrete) b.polyCallsConcrete++;
            if (hasConcrete || isHof) {
              const cur = b.polyTargets[targetKey] ?? { calls: 0, hof: 0, concrete: 0, shapes: [] };
              cur.calls++;
              if (isHof) cur.hof++;
              if (hasConcrete) cur.concrete++;
              for (const s of shapes) if (!cur.shapes.includes(s)) cur.shapes.push(s);
              b.polyTargets[targetKey] = cur;
            }
          } else if (isHof) {
            const targetKey = bareKeyOfDef(root);
            const cur = b.polyTargets[targetKey] ?? { calls: 0, hof: 0, concrete: 0, shapes: [] };
            cur.calls++;
            cur.hof++;
            b.polyTargets[targetKey] = cur;
          }
        } else if (n.$ === "Make") {
          if (n.ctor === "Some" && n.args.length >= 1) b.someMake[classifyMaybePayload(n.args[0]!.ty)]++;
          const wid = wrapperByCtor.get(n.ctor);
          if (wid) wrapperMap.get(wid)!.liveMakes++;
          const pid = pack62ByCtor.get(n.ctor);
          if (pid) pack62Map.get(pid)!.liveMakes++;
          const padt = paramByCtor.get(n.ctor);
          if (padt && n.ty.k === "adt" && n.ty.args.some((a) => a.k !== "any")) {
            paramAdtMap.get(padt)!.concreteMakes++;
            b.paramConcreteMakesAll++;
          }
          const cd = u.ctors.get(n.ctor);
          if (cd && enumCounts.has(cd.type)) enumMakes.set(cd.type, (enumMakes.get(cd.type) ?? 0) + 1);
        } else if (n.$ === "Match") {
          const ctors = n.arms.map((a) => (a.pat.k === "ctor" ? a.pat.ctor : null)).filter((x): x is string => x !== null);
          if (ctors.some((c) => c === "None" || c === "Some")) {
            b.maybeMatch[classifyMaybePayload(maybePayload(n.on.ty))]++;
          } else if (ctors.length > 0) {
            const cd = u.ctors.get(ctors[0]!);
            if (cd && enumCounts.has(cd.type)) enumMatches.set(cd.type, (enumMatches.get(cd.type) ?? 0) + 1);
          }
        }
      });
    }

    for (const [own, set] of polyDefsInFile) getBucket(own).polyDefsDefined = set.size;

    for (const [id, w] of wrapperMap) {
      const own = ownerOfAdt(id);
      if (own !== "Base") getBucket(own).wrapperTypes.push({ key: bareKeyOfAdt(id), inner: w.inner, liveMakes: w.liveMakes, inContainers: w.inContainers });
    }
    for (const [id, ctors] of enumCounts) {
      const own = ownerOfAdt(id);
      if (own !== "Base") getBucket(own).enumTypes.push({ key: bareKeyOfAdt(id), ctors, liveMakes: enumMakes.get(id) ?? 0, liveMatches: enumMatches.get(id) ?? 0 });
    }
    for (const [id, p] of pack62Map) {
      const own = ownerOfAdt(id);
      if (own !== "Base") getBucket(own).pack62Types.push({ key: bareKeyOfAdt(id), bits: p.bits, liveMakes: p.liveMakes });
    }
    for (const [id, p] of paramAdtMap) {
      const own = ownerOfAdt(id);
      if (own !== "Base") getBucket(own).paramAdts.push({ key: bareKeyOfAdt(id), anySlots: p.anySlots, concreteMakes: p.concreteMakes });
    }

    return { status: "ok", buckets: [...buckets.values()] };
  } catch (e: unknown) {
    return { status: "emit_refused", err: e instanceof Error ? e.message : String(e), buckets: [] };
  } finally {
    C.IMAGE = null;
    C.RUNTIME_PKG = null;
  }
}

async function runHubWorker(manifestPath: string, start: number, end: number, outPath: string): Promise<void> {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as HubManifest;
  const libDirReal = fs.realpathSync(resolveLibDir(manifestPath, manifest));
  const out: WorkerOut = { outcomes: [], buckets: [] };
  for (let i = start; i < end && i < manifest.units.length; i++) {
    const unit = manifest.units[i]!;
    const res = await analyzeHubUnit(unit, libDirReal);
    out.outcomes.push({ pkg: unit.pkg, file: unit.file, status: res.status, ...(res.err ? { err: res.err } : {}) });
    for (const b of res.buckets) out.buckets.push(b);
  }
  fs.writeFileSync(outPath, JSON.stringify(out));
}

function summarizeBuckets(label: string, buckets: FileBucket[], packages: HubManifest["packages"]): void {
  const fmtKey = (k: string): string => {
    const slash = k.indexOf("/");
    if (slash < 0) return k;
    const hash = k.slice(0, slash);
    const pkg = packages[hash]?.name;
    return pkg ? `${pkg}:${k.slice(slash + 1)}` : k;
  };
  const polyShapes: Record<ArgShape, number> = { product: 0, string: 0, "maybe-concrete": 0, scalar: 0, other: 0 };
  const someMake: Record<MaybeKind, number> = { "concrete-non-maybe": 0, "nested-maybe": 0, any: 0 };
  const maybeMatch: Record<MaybeKind, number> = { "concrete-non-maybe": 0, "nested-maybe": 0, any: 0 };
  let reachDefs = 0,
    liveDefs = 0,
    preHof = 0,
    liveHof = 0,
    liveApply = 0,
    polyDefs = 0,
    polyCalls = 0,
    polyConc = 0;
  let wrapMakes = 0,
    wrapTypes = 0,
    enumTypes = 0,
    enumGe3 = 0,
    enumMakes = 0,
    enumMatches = 0,
    pack62Makes = 0,
    pack62Types = 0;
  let paramTypes = 0,
    paramMakesDef = 0,
    paramMakesAll = 0;
  const maybeCtors = new Set<string>();
  const wrappers: FileBucket["wrapperTypes"] = [];
  const enums: FileBucket["enumTypes"] = [];
  const packs: FileBucket["pack62Types"] = [];
  const params: FileBucket["paramAdts"] = [];
  const polyMap = new Map<string, { calls: number; hof: number; concrete: number; shapes: Set<string> }>();

  for (const b of buckets) {
    reachDefs += b.reachDefs;
    liveDefs += b.liveDefs;
    preHof += b.preHof;
    liveHof += b.liveHof;
    liveApply += b.liveApply;
    polyDefs += b.polyDefsDefined;
    polyCalls += b.polyCalls;
    polyConc += b.polyCallsConcrete;
    paramMakesAll += b.paramConcreteMakesAll;
    for (const k of Object.keys(polyShapes) as ArgShape[]) polyShapes[k] += b.polyArgShapes[k];
    for (const k of Object.keys(someMake) as MaybeKind[]) {
      someMake[k] += b.someMake[k];
      maybeMatch[k] += b.maybeMatch[k];
    }
    for (const c of b.maybeFieldCtors) maybeCtors.add(c);
    for (const w of b.wrapperTypes) {
      wrapTypes++;
      wrapMakes += w.liveMakes;
      wrappers.push(w);
    }
    for (const e of b.enumTypes) {
      enumTypes++;
      if (e.ctors >= 3) enumGe3++;
      enumMakes += e.liveMakes;
      enumMatches += e.liveMatches;
      enums.push(e);
    }
    for (const p of b.pack62Types) {
      pack62Types++;
      pack62Makes += p.liveMakes;
      packs.push(p);
    }
    for (const p of b.paramAdts) {
      paramTypes++;
      paramMakesDef += p.concreteMakes;
      params.push(p);
    }
    for (const [k, v] of Object.entries(b.polyTargets)) {
      const cur = polyMap.get(k) ?? { calls: 0, hof: 0, concrete: 0, shapes: new Set<string>() };
      cur.calls += v.calls;
      cur.hof += v.hof;
      cur.concrete += v.concrete;
      for (const s of v.shapes) cur.shapes.add(s);
      polyMap.set(k, cur);
    }
  }

  wrappers.sort((a, b) => b.liveMakes - a.liveMakes || b.inContainers - a.inContainers);
  enums.sort((a, b) => b.liveMatches - a.liveMatches || b.liveMakes - a.liveMakes);
  packs.sort((a, b) => b.liveMakes - a.liveMakes);
  params.sort((a, b) => b.concreteMakes - a.concreteMakes);
  const topPoly = [...polyMap.entries()]
    .map(([id, v]) => ({ id, calls: v.calls, hof: v.hof, concrete: v.concrete, shapes: [...v.shapes].join(",") || "-" }))
    .sort((a, b) => b.calls - a.calls)
    .slice(0, 15);

  console.log(`\n=== ${label} (${buckets.length} distinct source files) ===`);
  console.log([label, reachDefs, liveDefs, preHof, liveHof, liveApply, polyDefs, polyCalls, polyConc, someMake["concrete-non-maybe"], someMake.any, maybeMatch["concrete-non-maybe"], maybeMatch.any, wrapMakes, enumMatches, pack62Makes, paramMakesAll].join("\t"));
  console.log(`  polyArgShapes: ${JSON.stringify(polyShapes)}`);
  console.log(`  Some Make: ${JSON.stringify(someMake)} | Maybe Match: ${JSON.stringify(maybeMatch)} | Ctors storing Maybe: ${maybeCtors.size}`);
  console.log(
    `  1-field Data wrappers (${wrapTypes} types, liveMakes=${wrapMakes}): ${wrappers
      .slice(0, 10)
      .map((w) => `${fmtKey(w.key)}(${w.inner},makes=${w.liveMakes},ctr=${w.inContainers})`)
      .join(", ")}`,
  );
  console.log(
    `  Fieldless enums (${enumTypes} types, >=3:${enumGe3}, makes=${enumMakes}, matches=${enumMatches}): ${enums
      .slice(0, 10)
      .map((e) => `${fmtKey(e.key)}(k=${e.ctors},m=${e.liveMatches})`)
      .join(", ")}`,
  );
  console.log(
    `  <=62-bit multi-field Data (${pack62Types} types, liveMakes=${pack62Makes}): ${packs
      .slice(0, 10)
      .map((p) => `${fmtKey(p.key)}(${p.bits}b,makes=${p.liveMakes})`)
      .join(", ")}`,
  );
  console.log(
    `  Parameterized ADTs w/ any slots (${paramTypes} pkg types, pkgMakes=${paramMakesDef}, allInclBaseMakes=${paramMakesAll}): ${params
      .slice(0, 10)
      .map((p) => `${fmtKey(p.key)}(any=${p.anySlots},makes=${p.concreteMakes})`)
      .join(", ")}`,
  );
  console.log(`  Top poly/HOF targets: ${topPoly.map((t) => `${fmtKey(t.id)}[c=${t.calls},hof=${t.hof},conc=${t.concrete},${t.shapes}]`).join(" | ")}`);
}

async function runHubCoordinator(manifestPath: string): Promise<void> {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as HubManifest;
  const libDir = resolveLibDir(manifestPath, manifest);
  const total = manifest.units.length;
  const jobs = 4;
  const batchSize = 35;
  const workTmp = path.join(path.dirname(manifestPath), "worker-out");
  fs.mkdirSync(workTmp, { recursive: true });

  const batches: { start: number; end: number; out: string }[] = [];
  for (let s = 0, idx = 0; s < total; s += batchSize, idx++) {
    batches.push({ start: s, end: Math.min(s + batchSize, total), out: path.join(workTmp, `b${idx}.json`) });
  }

  const missingBatches = batches.filter((b) => !fs.existsSync(b.out) || fs.statSync(b.out).size === 0);
  if (missingBatches.length > 0 && missingBatches.length === batches.length) {
    let next = 0;
    let completed = 0;
    const runWorker = async (): Promise<void> => {
      while (next < missingBatches.length) {
        const b = missingBatches[next++]!;
        const proc = Bun.spawn(["bun", import.meta.path, "--hub-worker", manifestPath, String(b.start), String(b.end), b.out], { env: { ...process.env, BEND_LIB: libDir }, stdout: "inherit", stderr: "inherit" });
        const timer = setTimeout(() => {
          console.error(`batch ${b.start}..${b.end} exceeded 90 s; killing`);
          proc.kill();
        }, 90_000);
        const code = await proc.exited;
        clearTimeout(timer);
        if (code !== 0) console.error(`batch ${b.start}..${b.end} failed (code ${code}); falling back to per-unit`);
        completed++;
        console.error(`  batch ${b.start}..${b.end} done (${completed}/${missingBatches.length})`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, missingBatches.length) }, runWorker));
  }

  const stillMissing = batches.filter((b) => !fs.existsSync(b.out) || fs.statSync(b.out).size === 0);
  for (const b of stillMissing) {
    const unitIndices = Array.from({ length: b.end - b.start }, (_, k) => b.start + k);
    const unitOuts = new Map<number, string>();
    let uNext = 0;
    const runUnitWorker = async (): Promise<void> => {
      while (uNext < unitIndices.length) {
        const idx = unitIndices[uNext++]!;
        const u = manifest.units[idx]!;
        const uOut = path.join(workTmp, `u${idx}.json`);
        unitOuts.set(idx, uOut);
        if (fs.existsSync(uOut) && fs.statSync(uOut).size > 0) continue;
        const t0 = Date.now();
        let timedOut = false;
        const proc = Bun.spawn(["bun", import.meta.path, "--hub-worker", manifestPath, String(idx), String(idx + 1), uOut], { env: { ...process.env, BEND_LIB: libDir }, stdout: "inherit", stderr: "inherit" });
        const timer = setTimeout(() => {
          timedOut = true;
          console.error(`  unit ${idx} ${u.pkg}:${u.file} exceeded 25 s; killing`);
          proc.kill("SIGKILL");
        }, 25_000);
        const code = await proc.exited;
        clearTimeout(timer);
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        if (timedOut) {
          const rec: WorkerOut = { outcomes: [{ pkg: u.pkg, file: u.file, status: "timeout", err: "exceeded 25 s" }], buckets: [] };
          fs.writeFileSync(uOut, JSON.stringify(rec));
        } else if (code !== 0) {
          throw new Error(`unit ${idx} (${u.pkg}:${u.file}) exited with ${code}`);
        } else if (Number(sec) >= 2.0) {
          console.error(`  unit ${idx} ${u.pkg}:${u.file} ${sec}s`);
        }
      }
    };
    await Promise.all(Array.from({ length: jobs }, runUnitWorker));
    const merged: WorkerOut = { outcomes: [], buckets: [] };
    for (const idx of unitIndices) {
      const part = JSON.parse(fs.readFileSync(unitOuts.get(idx)!, "utf8")) as WorkerOut;
      merged.outcomes.push(...part.outcomes);
      merged.buckets.push(...part.buckets);
    }
    fs.writeFileSync(b.out, JSON.stringify(merged));
  }

  const outcomes: WorkerOut["outcomes"] = [];
  const dedup = new Map<string, FileBucket>();
  const rank = (b: FileBucket): number => (b.fromRootUnit ? 2 : b.fromOwnPkg ? 1 : 0);
  for (const b of batches) {
    const res = JSON.parse(fs.readFileSync(b.out, "utf8")) as WorkerOut;
    outcomes.push(...res.outcomes);
    for (const bucket of res.buckets) {
      const prev = dedup.get(bucket.canonFile);
      const r = rank(bucket);
      const pr = prev ? rank(prev) : -1;
      if (!prev || r > pr || (r === pr && bucket.liveDefs > prev.liveDefs)) dedup.set(bucket.canonFile, bucket);
    }
  }

  const ok = outcomes.filter((o) => o.status === "ok").length;
  const bendFail = outcomes.filter((o) => o.status === "bend_fail");
  const emitRefused = outcomes.filter((o) => o.status === "emit_refused");
  const timedOut = outcomes.filter((o) => o.status === "timeout");
  console.log(`=== BendHub Units (${Object.keys(manifest.packages).length} pure packages, ${total} units) ===`);
  console.log(`  ok=${ok}, bend_fail=${bendFail.length}, emit_refused=${emitRefused.length}, timeout=${timedOut.length}`);
  if (bendFail.length > 0)
    console.log(
      `  bend_fail sample: ${bendFail
        .slice(0, 6)
        .map((x) => `${x.pkg}:${x.file}`)
        .join(", ")}`,
    );
  if (emitRefused.length > 0) console.log(`  emit_refused: ${emitRefused.map((x) => `${x.pkg}:${x.file} (${x.err})`).join("; ")}`);
  if (timedOut.length > 0) console.log(`  timeout: ${timedOut.map((x) => `${x.pkg}:${x.file}`).join(", ")}`);

  const allBuckets = [...dedup.values()];
  const libBuckets = allBuckets.filter((b) => !b.isSpec);
  summarizeBuckets("bendhub-all", allBuckets, manifest.packages);
  summarizeBuckets("bendhub-lib", libBuckets, manifest.packages);
}

const args = process.argv.slice(2);
if (args[0] === "--hub" && args[1]) {
  await runHubCoordinator(args[1]);
} else if (args[0] === "--hub-worker" && args[1] && args[2] && args[3] && args[4]) {
  await runHubWorker(args[1], Number(args[2]), Number(args[3]), args[4]);
} else {
  await main();
}
