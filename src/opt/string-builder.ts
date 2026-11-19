import { C } from "../context.ts";
import { report, reportDefSyms, reportLocal, reportParam } from "../emit-cl.ts";
import type { Name } from "../emit-cl.ts";
import { sx_flat, sx_show } from "./frames.ts";
import { readBackWhy } from "./pairs.ts";
import { sx_parse, sx_unreadable } from "./strictness.ts";
import type { Sx } from "./strictness.ts";
// ---- String Builder Loop Pass ----
// A self-tail loop that builds a string one character at a time puts each
// character in front of an accumulator parameter: every jump sets it to
// (bstr-con c (bstr-store acc)), and the rounds read it nowhere else, only the
// returns. Each bstr-con makes a node, and the string is a chain of them until
// something flattens it. This pass keeps the characters in a buffer local to
// the call instead, filled from the back (bsb-con), and the returns read
// (let ((acc (bsb-done buffer start acc0))) ...), once per return, where acc0,
// the parameter, now keeps the value it came in with. The buffer starts as "". The jump still names the parameter, set to itself, so the
// character is computed where it was.

// For the report. A candidate: a parameter of a loop's defun that some jump sets to a
// character in front of something, (bstr-con c x), found in each defun of a def's text.
function buildCands(def: string): { fn: string; params: string[]; ks: string[] }[] {
  if (!C.REPORTING || !def.includes("(cl:go :loop)") || !def.includes("(bstr-con ")) return [];
  const out: { fn: string; params: string[]; ks: string[] }[] = [];
  for (const f of sx_parse(def)) {
    if (typeof f === "string" || f[0] !== "defun" || typeof f[1] !== "string" || typeof f[2] === "string") continue;
    const params = f[2].filter((q): q is string => typeof q === "string");
    const ks = new Set<string>();
    const find = (x: Sx): void => {
      if (typeof x === "string") return;
      if (x[0] === "cl:psetq" || x[0] === "cl:psetf")
        for (let i = 1; i + 1 < x.length; i += 2) {
          const e = x[i + 1];
          if (typeof x[i] === "string" && params.includes(x[i] as string) && typeof e !== "string" && e[0] === "bstr-con") ks.add(x[i] as string);
        }
      x.forEach(find);
    };
    find(f);
    if (ks.size > 0) out.push({ fn: f[1], params, ks: params.filter((k) => ks.has(k)) });
  }
  return out;
}

export function buildCl(defTexts: string[]): string[] {
  const syms = C.REPORTING ? reportDefSyms() : new Map<string, Name>();
  const bendParam = (fn: string, params: string[], k: string): string => reportParam(syms, fn, params.indexOf(k), k);
  // every candidate of the def declined, for a reason that holds for the whole defun
  const skip = (def: string, why: string): string => {
    for (const c of buildCands(def)) for (const k of c.ks) report("build", c.fn, `declined: parameter ${bendParam(c.fn, c.params, k)}: ${why}`);
    return def;
  };
  const count = (x: Sx, a: string): number => (typeof x === "string" ? (x === a ? 1 : 0) : x.reduce((n: number, y) => n + count(y, a), 0));
  const subst = (x: Sx, a: string, by: Sx): Sx => (typeof x === "string" ? (x === a ? by : x) : x.map((y) => subst(y, a, by)));
  const deferred = (x: Sx, a: string): boolean =>
    typeof x !== "string" && (["make-bthunk", "lambda", "cl:lambda", "function", "quote"].includes(x[0] as string) ? count(x, a) > 0 : x.some((y) => deferred(y, a)));
  return defTexts.map((def) => {
    if (!def.includes("(cl:go :loop)") || !def.includes("(bstr-con ")) return def;
    if (def.includes("($pc ")) return skip(def, "its loop runs several defs that call each other in tail position, and they share its parameters");
    const d = def.search(/^\(defun /m);
    if (d < 0) return def;
    if (def.indexOf("\n(defun ", d + 1) >= 0) return skip(def, readBackWhy.several(def));
    if (sx_unreadable(def)) return skip(def, readBackWhy.unreadable);
    const forms = sx_parse(def.slice(d));
    if (forms.length !== 1) return skip(def, readBackWhy.body);
    const form = forms[0] as Sx[];
    const [, name, params] = form;
    if (typeof name !== "string" || typeof params === "string") return skip(def, readBackWhy.name);
    if (!params.every((q) => typeof q === "string" && !q.startsWith("&"))) return skip(def, readBackWhy.lambdaList);
    let rest = form.slice(3);
    const decls: Sx[] = [];
    while (rest.length > 1 && typeof rest[0] !== "string" && rest[0][0] === "declare") {
      decls.push(rest[0]);
      rest = rest.slice(1);
    }
    if (rest.length !== 1) return skip(def, readBackWhy.body);
    const loop = rest[0];
    if (typeof loop === "string" || loop.length !== 4 || loop[0] !== "cl:prog" || typeof loop[1] === "string" || loop[1].length !== 0 || loop[2] !== ":loop")
      return skip(def, "its loop has variables of its own or more than one form: another pass (Heap Frames, Forward String) made it");
    let body = loop[3];
    if (typeof body === "string" || body[0] !== "let*" || typeof body[1] === "string") return skip(def, "a round of its loop does not start by naming its parameters");
    if (count(body, "cl:prog") !== 0) return skip(def, "a round of its loop holds another loop");
    const outer: Sx[] = [];
    const typed: Sx[] = [];
    // the candidates, by parameter, each reported once: applied or why not
    const cands = new Set(buildCands(def).flatMap((c) => (c.fn === name ? c.ks : [])));
    // a parameter by the name a round gives it, else by the def's own (a twin's defun has no def of its own)
    const named = new Map((body[1] as Sx[]).flatMap((b): [string, string][] => (Array.isArray(b) && typeof b[0] === "string" && typeof b[1] === "string" && C.FL.locals.has(b[0]) ? [[b[1], b[0]]] : [])));
    const pname = (k: string): string => (named.has(k) ? reportLocal(named.get(k)!) : bendParam(name, params as string[], k));
    const no = (k: string, why: string): void => {
      if (!cands.delete(k)) return;
      report("build", name, `declined: parameter ${pname(k)}: ${why}`);
    };
    for (const b of body[1] as Sx[]) {
      if (typeof b === "string" || b.length !== 2 || typeof b[0] !== "string" || typeof b[1] !== "string") continue;
      const [v, k] = b as [string, string];
      if (!(params as string[]).includes(k)) continue;
      if (count(body, v) < 2) {
        no(k, "the loop never reads it");
        continue;
      }
      // every jump sets k to (bstr-con c (bstr-store v)) or (bstr-con c v)
      const sets: Sx[][] = [];
      const findSets = (x: Sx): void => {
        if (typeof x === "string") return;
        if (x[0] === "cl:psetq" || x[0] === "cl:psetf") sets.push(x);
        x.forEach(findSets);
      };
      findSets(body);
      let slots = 0;
      let ok = sets.length > 0;
      let why = "";
      for (const st of sets) {
        const at = st.findIndex((y, i) => i % 2 === 1 && y === k);
        if (at < 0) { ok = false; why = "a call of itself in tail position passes it on as it is"; break; }
        const e = st[at + 1];
        if (e === v || e === k) { ok = false; why = "a call of itself in tail position passes it on as it is"; break; }
        if (typeof e === "string" || e[0] !== "bstr-con" || e.length !== 3) { ok = false; why = "a call of itself in tail position passes something other than a character in front of it"; break; }
        const acc = e[2];
        const accOk = acc === v || (typeof acc !== "string" && acc.length === 2 && acc[0] === "bstr-store" && acc[1] === v);
        if (!accOk) {
          ok = false;
          const inner = typeof acc !== "string" && acc.length === 2 && acc[0] === "bstr-store" ? acc[1] : acc;
          why =
            typeof inner !== "string" && inner.length === 2 && inner[0] === "bforce" && inner[1] === v
              ? "it is lazy: a call of itself in tail position forces it to put a character in front of it"
              : "a call of itself in tail position puts a character in front of something other than it";
          break;
        }
        if (count(e[1], v) !== 0) { ok = false; why = "a call of itself in tail position reads it to compute the character it puts in front"; break; }
        slots++;
      }
      if (!ok) {
        no(k, why);
        continue;
      }
      // the rest of the reads of v are in returns, evaluated there
      let rets = 0;
      let retOk = true;
      const findRets = (x: Sx): void => {
        if (typeof x === "string") return;
        if (x[0] === "cl:return") {
          const c = count(x, v);
          if (c > 0 && deferred(x, v)) retOk = false;
          rets += c;
          return;
        }
        x.forEach(findRets);
      };
      findRets(body);
      // v: its binding, one per slot, the returns; k: its binding, one place per slot
      if (!retOk) {
        no(k, "a value the loop returns reads it inside a lambda or a thunk");
        continue;
      }
      if (count(body, v) !== 1 + slots + rets) {
        no(k, "a round reads it other than to put a character in front of it");
        continue;
      }
      if (count(body, k) !== 1 + slots) {
        no(k, "a round reads the loop's register for it other than through its name");
        continue;
      }
      const bb = `${k}$sb`;
      const bp = `${k}$sp`;
      const rewrite = (x: Sx): Sx => {
        if (typeof x === "string") return x;
        if (x[0] === "cl:return") return count(x, v) === 0 ? x : ["cl:return", ["let", [[v, ["bsb-done", bb, bp, k]]], x[1]]];
        if (x[0] === "cl:psetq" || x[0] === "cl:psetf") {
          const at = x.findIndex((y, i) => i % 2 === 1 && y === k);
          const e = x[at + 1] as Sx[];
          return x.map((y, i) => (i === at + 1 ? ["cl:progn", ["multiple-value-setq", [bb, bp], ["bsb-con", bb, bp, rewrite(e[1])]], k] : rewrite(y)));
        }
        return x.map(rewrite);
      };
      body = [body[0], (body[1] as Sx[]).filter((y) => y !== b), ...(body as Sx[]).slice(2).map(rewrite)];
      outer.push([bb, '""'], [bp, "0"]);
      typed.push(["type", "bend-str", bb], ["type", "fixnum", bp]);
      if (cands.delete(k)) report("build", name, `applied, parameter ${pname(k)}: the characters go into a buffer`);
    }
    for (const k of [...cands]) no(k, "a round of its loop does not name it once at its start");
    if (outer.length === 0) return def;
    const out: Sx = ["let", outer, ["declare", ...typed], ["cl:prog", [], ":loop", body]];
    return def.slice(0, d) + `(defun ${name} (${(params as string[]).join(" ")})\n` + decls.map((x) => `  ${sx_flat(x)}\n`).join("") + `  ${sx_show(out, 2)})\n`;
  });
}

