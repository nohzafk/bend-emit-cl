import { children, hasJump, readsVar } from "../ir/node.ts";
import type { Node, Var } from "../ir/node.ts";
import { readTy } from "../lower/heads.ts";
import { P } from "../lower/to-values.ts";
import { sx_parse, type Sx } from "./lisp-forms.ts";
import { cellLink } from "./form.ts";
import { show, showArm, showSub } from "./print.ts";

// ---- The Printer: a Loop with Frames ----
// The loop keeps its frames on a list, $k. A Jump with a frame pushes the site's saved variables (nil when it saves
// none and the loop has one site), then the site's number when the loop has more than one, sets the slots and goes
// to :loop. A round that ends in a value sets $r and goes to :unwind, which returns $r when $k is empty, and else
// pops the newest frame: the site's number, the saved variables under their own names, and sets $r to the hole.
// A site whose hole is the rest of a round is written as a round's end is: it sets $r and goes to :unwind, or
// sets the slots and goes to :loop.
// A loop that gives several values keeps them in the frames' result variables, and sets them together.
// $k holds anything and a result variable starts as nil, so SBCL has no type for what is read from them: a saved
// variable taken off $k, and a result variable read in a hole, are told their types there (readTy).

const FWD_PROG = `(cl:prog ((\$fb "") (\$fp 0))\n`;

function sx_flat(x: Sx): string {
  return typeof x === "string" ? x : `(${x.map(sx_flat).join(" ")})`;
}

function sx_show(x: Sx, ind: number): string {
  if (typeof x === "string") return x;
  const flat = sx_flat(x);
  if (ind + flat.length <= 112 || x.length === 0) return flat;
  const head = x[0];
  let s = `(${typeof head === "string" ? head : sx_show(head, ind + 1)}`;
  let start = 1;
  if (typeof head === "string" && x.length > 1 && ["let*", "let", "cl:prog", "cl:lambda", "lambda", "cl:return", "cl:push"].includes(head)) {
    s += ` ${sx_show(x[1], ind + head.length + 2)}`;
    start = 2;
  }
  const pad = " ".repeat(ind + 2);
  for (let i = start; i < x.length; i++) s += `\n${pad}${sx_show(x[i], ind + 2)}`;
  return `${s})`;
}

const one = (text: string): Sx => {
  const read = sx_parse(text);
  if (read.length !== 1) throw new Error(`bend-emit-cl: not one form: ${text}`);
  return read[0]!;
};

/** The loop's text. */
export function showFrameLoop(loop: Extract<Node, { $: "Loop" }>): string {
  const fr = loop.frames;
  const arm = loop.arms[0];
  if (!fr || !arm || loop.arms.length !== 1 || fr.r.hint !== "$r") throw new Error("bend-emit-cl: showFrameLoop takes a loop of one arm with frames, its result variable named $r");
  const sites = fr.sites;
  const many = sites.length > 1;
  const res = [fr.r, ...(fr.rs ?? [])];
  // several values: they are kept in the variables rs, and set together
  const rs = fr.rs?.map((v) => v.hint);
  const setAll = (x: Node): string => (x.$ === "Values" ? `(cl:psetq ${x.vals.map((v, i) => `${rs![i]} ${show(v)}`).join(" ")})` : `(cl:multiple-value-setq (${rs!.join(" ")}) ${show(x)})`);
  const tail = (x: Node): string => {
    switch (x.$) {
      case "Let":
      case "Match":
      case "BindValues":
        return showSub(x, tail);
      case "Fail":
        return show(x);
      case "Jump": {
        const steps = [`(cl:psetq ${x.args.map((a, i) => `$${i} ${show(a)}`).join(" ")})`, "(cl:go :loop)"];
        if (x.frame !== undefined) {
          const vals = sites[x.frame]!.saved.map((v) => v.hint);
          const pushes = (vals.length > 0 || many ? vals : ["nil"]).map((v) => `(cl:push ${v} $k)`);
          if (many) pushes.push(`(cl:push ${x.frame} $k)`);
          steps.unshift(...pushes);
        }
        return `(cl:progn ${steps.join(" ")})`;
      }
      default:
        // a choice that goes round at one end, and a type said around one: each end is written as an end
        if (x.$ === "Prim" && x.op === P.if && hasJump(x)) return `(if ${show(x.args[0]!)} ${tail(x.args[1]!)} ${tail(x.args[2]!)})`;
        if (x.$ === "Prim" && x.op === P.the && hasJump(x.args[1]!)) return tail(x.args[1]!);
        return `(cl:progn ${rs ? setAll(x) : `(cl:setq $r ${show(x)})`} (cl:go :unwind))`;
    }
  };
  const out = one(showArm(arm.params.map((p) => p.v.hint), arm.body, 1, tail));
  // A function value made in a hole that reads the result: it reads this frame's result, so it
  // gets a binding of its own; the loop's variable is set again by the next frame.
  const held = (h: Node): string[] => {
    const res = new Set<Var>([fr.r, ...(fr.rs ?? [])]);
    const out = new Set<string>();
    const walk = (x: Node, under: boolean): void => {
      if (under && x.$ === "Var" && res.has(x.v)) out.add(x.v.hint);
      children(x).forEach((c) => walk(c, under || x.$ === "Lam"));
    };
    walk(h, false);
    return [...out];
  };
  // the hole's value, computed under those bindings, and under one for each result variable it reads that has a
  // type to say; the loop's variables are set outside them
  const own = (h: Node): string | null => {
    const hs = new Set(held(h));
    const binds = res.flatMap((v) => {
      const ty = readsVar(h, v) ? readTy(v.ty) : null;
      return ty !== null ? [`(${v.hint} (the ${ty} ${v.hint}))`] : hs.has(v.hint) ? [`(${v.hint} ${v.hint})`] : [];
    });
    if (binds.length === 0) return null;
    const value = h.$ === "Values" ? `(values ${h.vals.map(show).join(" ")})` : show(h);
    return `(cl:let (${binds.join(" ")}) ${value})`;
  };
  const texts = sites.map((s) => {
    if (s.ends) return one(tail(s.hole));
    const o = own(s.hole);
    return one(rs ? (o ? `(cl:multiple-value-setq (${rs.join(" ")}) ${o})` : setAll(s.hole)) : (o ?? show(s.hole)));
  });

  const step = (i: number): Sx => {
    const fill: Sx = rs || sites[i]!.ends ? texts[i]! : ["cl:setq", "$r", texts[i]!];
    const saved = sites[i]!.saved;
    if (saved.length === 0) return many ? fill : ["cl:progn", ["cl:pop", "$k"], fill];
    const pop = (v: Var): Sx => {
      const ty = readTy(v.ty);
      return ty === null ? ["cl:pop", "$k"] : ["the", one(ty), ["cl:pop", "$k"]];
    };
    return ["let*", [...saved].reverse().map((v) => [v.hint, pop(v)]), fill];
  };
  const unwind: Sx = many ? ["cl:case", ["cl:pop", "$k"], ...sites.map((_, i) => [i === sites.length - 1 ? "cl:t" : String(i), step(i)])] : step(0);
  const vars: Sx[] = [["$k", "nil"], ...(rs ?? ["$r"]).map((v): Sx => [v, "nil"])];
  const result: Sx = rs ? ["values", ...rs] : "$r";
  // a rest of a round goes where it ends: with nothing but those, nothing comes after the frame's step
  const after: Sx[] = sites.every((s) => s.ends) ? [] : [["cl:go", ":unwind"]];
  return sx_show(["cl:prog", vars, ":loop", out, ":unwind", ["cl:when", ["cl:null", "$k"], ["cl:return", result]], unwind, ...after], 2);
}

// ---- A Loop with Cells ----
// The loop keeps the first cell of the list it builds in $head and the last in $last. A Jump with a cell makes the
// cell, (cons e nil), links it into $last's tail or makes it $head, sets the slots and goes to :loop. A round that
// ends in a value sets $r and goes to :done, which returns $r when the loop made no cell, and else puts $r in the
// last cell's tail and returns $head. The cells are the loop's own until it returns: no one else sees a tail set.
export function showCellLoop(loop: Extract<Node, { $: "Loop" }>): string {
  const arm = loop.arms[0];
  if (!loop.cells || !arm || loop.arms.length !== 1) throw new Error("bend-emit-cl: showCellLoop takes a loop of one arm with cells");
  const tail = (x: Node): string => {
    switch (x.$) {
      case "Let":
      case "Match":
      case "BindValues":
        return showSub(x, tail);
      case "Fail":
        return show(x);
      case "Jump": {
        const steps = [...(x.cell ? [sx_flat(cellLink(one(show(x.cell))))] : []), `(cl:psetq ${x.args.map((a, i) => `$${i} ${show(a)}`).join(" ")})`, "(cl:go :loop)"];
        return `(cl:progn ${steps.join(" ")})`;
      }
      default:
        // a choice that goes round at one end, and a type said around one: each end is written as an end
        if (x.$ === "Prim" && x.op === P.if && hasJump(x)) return `(if ${show(x.args[0]!)} ${tail(x.args[1]!)} ${tail(x.args[2]!)})`;
        if (x.$ === "Prim" && x.op === P.the && hasJump(x.args[1]!)) return tail(x.args[1]!);
        return `(cl:progn (cl:setq $r ${show(x)}) (cl:go :done))`;
    }
  };
  const out = one(showArm(arm.params.map((p) => p.v.hint), arm.body, 1, tail));
  const vars: Sx[] = [["$head", "nil"], ["$last", "nil"], ["$r", "nil"]];
  const decl: Sx = ["declare", ["type", "list", "$head", "$r"], ["type", ["or", "null", "cons"], "$last"]];
  return sx_show(["cl:prog", vars, decl, ":loop", out, ":done", ["cl:when", ["cl:null", "$last"], ["cl:return", "$r"]], ["cl:setf", ["cl:cdr", "$last"], "$r"], ["cl:return", "$head"]], 2);
}

// ---- A Loop with a Buffer ----
// The buffer is $fb, written below $fp. A Jump writes its pieces (bfwd-con a character, bfwd-append a string), sets
// the slots and goes to :loop; a round that ends in a value returns the buffer joined in front of it (bfwd-done).
export function showBufferLoop(loop: Extract<Node, { $: "Loop" }>): string {
  const arm = loop.arms[0];
  if (!loop.buffer || !arm || loop.arms.length !== 1) throw new Error("bend-emit-cl: showBufferLoop takes a loop of one arm with a buffer");
  const tail = (x: Node): string => {
    switch (x.$) {
      case "Let":
      case "Match":
      case "BindValues":
        return showSub(x, tail);
      case "Fail":
        return show(x);
      case "Jump": {
        const writes = (x.pieces ?? []).map((p) => `(multiple-value-setq ($fb $fp) (${p.char ? "bfwd-con" : "bfwd-append"} $fb $fp ${show(p.e)}))`);
        return `(cl:progn ${[...writes, `(cl:psetq ${x.args.map((a, i) => `$${i} ${show(a)}`).join(" ")})`, "(cl:go :loop)"].join(" ")})`;
      }
      default:
        return `(cl:return (bfwd-done $fb $fp ${show(x)}))`;
    }
  };
  const out = one(showArm(arm.params.map((p) => p.v.hint), arm.body, 1, tail));
  return `${FWD_PROG}   (declare (type bend-str $fb) (type fixnum $fp))\n   :loop\n    ${sx_show(out, 4)})`;
}
