// ---- IR: The Dump ----
// A unit as s-expressions, for a person and for a test's expected text. Nothing reads it back,
// and it has no version. docs/ir-rfc.md, section 3.6.
import { tyShow } from "./types.ts";
import { varDecl, varShow } from "./node.ts";
import type { Def, Node, Unit } from "./node.ts";

const lit = (v: number | string | boolean): string => (typeof v === "string" ? JSON.stringify(v) : Object.is(v, -0) ? "-0" : String(v));

/** One node on one line. */
export function nodeShow(n: Node): string {
  const list = (head: string, ...xs: string[]) => `(${[head, ...xs].join(" ")})`;
  const all = (xs: Node[]) => xs.map(nodeShow);
  switch (n.$) {
    case "Var":
      return varShow(n.v);
    case "Lit":
      return n.ty.k === "u32" || n.ty.k === "string" || n.ty.k === "bool" ? lit(n.value) : list("lit", n.ty.k, lit(n.value));
    case "Prim":
      return list("prim", n.op, ...all(n.args));
    case "Fail":
      return "(fail)";
    case "Call":
      return list("call", n.def, ...all(n.args));
    case "Apply":
      return list("apply", nodeShow(n.f), ...all(n.args));
    case "Lam":
      return list("lam", `(${n.params.map(varDecl).join(" ")})`, nodeShow(n.body));
    case "Let":
      return list("let", varDecl(n.v), nodeShow(n.val), nodeShow(n.body));
    case "Make":
      return list("make", n.ctor, ...all(n.args));
    case "Match":
      return list(
        "match",
        nodeShow(n.on),
        ...(n.self ? [`:as ${varDecl(n.self)}`] : []),
        ...n.arms.map((a) => {
          const p = a.pat.k === "ctor" ? list(a.pat.ctor, ...a.pat.fields.map(varDecl)) : a.pat.k === "lit" ? String(a.pat.value) : "_";
          return `(${p} ${nodeShow(a.body)})`;
        }),
      );
    case "Loop":
      return list(
        "loop",
        list("start", String(n.entry), ...all(n.inits)),
        ...n.arms.map((a) => `((${a.params.map((p) => `(${varShow(p.v)} ${tyShow(p.v.ty)})`).join(" ")}) ${nodeShow(a.body)})`),
        ...(n.own === undefined ? [] : [list("own", String(n.own))]),
        ...(n.buffer ? ["(buffer)"] : []),
        ...(n.cells ? ["(cells)"] : []),
        ...(n.frames ? [list("frames", n.frames.rs ? `(${n.frames.rs.map(varShow).join(" ")})` : varShow(n.frames.r), ...n.frames.sites.map((s) => `((${s.saved.map(varShow).join(" ")}) ${s.ends ? "ends " : ""}${nodeShow(s.hole)})`))] : []),
      );
    case "Jump":
      return list("jump", String(n.to), ...(n.frame === undefined ? [] : [`:frame ${n.frame}`]), ...(n.cell ? [list("cell", nodeShow(n.cell))] : []), ...(n.pieces ? [list("pieces", ...n.pieces.map((p) => list(p.char ? "char" : "string", nodeShow(p.e))))] : []), ...all(n.args));
    case "Field":
      return list("field", n.ctor, String(n.index), nodeShow(n.of));
    case "Fill":
      return list("fill", nodeShow(n.into), n.ctor, ...n.args.map((a, i) => (n.same?.[i] ? list("same", nodeShow(a)) : nodeShow(a))));
    case "Values":
      return list("values", ...all(n.vals));
    case "BindValues":
      return list("bind-values", `(${n.vars.map(varDecl).join(" ")})`, nodeShow(n.val), nodeShow(n.body));
  }
}

/** A def: its header on the first lines, its body on the last. */
export function defShow(d: Def): string {
  const head = [
    `(:module ${JSON.stringify(d.module)})`,
    `(:bend ${JSON.stringify(d.origin.def)} ${JSON.stringify(d.origin.file)} ${d.origin.line}${d.origin.variant === null ? "" : " " + JSON.stringify(d.origin.variant)})`,
    `(:params${d.params.map((p) => ` (${varShow(p.v)} ${tyShow(p.v.ty)})`).join("")})`,
    `(:ret ${tyShow(d.ret)})`,
    `(:inline ${d.inline})`,
    ...(d.onStack ? ["(:on-stack)"] : []),
    ...(d.noInline ? ["(:no-inline)"] : []),
    ...(d.f32Work ? ["(:f32-work)"] : []),
    ...(d.loop.length > 0 ? [`(:loop ${d.loop.join(" ")})`] : []),
  ];
  return `(def ${d.id} ${head.join(" ")}\n  ${d.body ? nodeShow(d.body) : "(:no-body)"})`;
}

/** The whole unit: its phase, its modules, its types, its defs, each in the order it was added. */
export function unitShow(u: Unit): string {
  const types = [...u.types.values()].map((t) => {
    const cs = t.ctors.map((k) => {
      const c = u.ctors.get(k)!;
      return `(${[c.id, `:${c.rep}`, ...c.fields.map((f) => `(${f.name} ${tyShow(f.ty)})`)].join(" ")})`;
    });
    return `(type ${t.id} (:module ${JSON.stringify(t.module)}) (:kind ${t.kind})${cs.map((c) => "\n  " + c).join("")})`;
  });
  const mods = [...u.modules.values()].map((m) => `(module ${JSON.stringify(m.id)} ${JSON.stringify(m.pkg)} ${JSON.stringify(m.file)})`);
  return [`(unit (:phase ${u.phase}))`, ...mods, ...types, ...[...u.defs.values()].map(defShow)].join("\n") + "\n";
}
