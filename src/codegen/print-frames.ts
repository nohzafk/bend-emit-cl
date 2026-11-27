import { loopSlots } from "./loop-slots.ts";
import { children, hasJump, readsVar } from "../ir/node.ts";
import type { Node, Var } from "../ir/node.ts";
import { readTy } from "../lower/heads.ts";
import { P } from "../lower/to-values.ts";
import { sx_parse, type Sx } from "./lisp-forms.ts";
import { show, showArm, showSub } from "./print.ts";

// ---- The Printer: a Loop with Frames ----
// A frame saves its variables in order; its resume clause binds them in reverse stack order.
// The stack and result variables have no declared types, so their reads say the types here.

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
  if (typeof head === "string" && x.length > 1 && ["let*", "let", "cl:prog", "cl:lambda", "lambda", "cl:return", "cl:push", "frame-loop", "resume"].includes(head)) {
    s += ` ${sx_show(x[1], ind + head.length + 2)}`;
    start = 2;
  }
  if (head === "frame-loop") {
    s += ` ${sx_flat(x[2]!)}`;
    start = 3;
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
export function showFrameLoop(loop: Extract<Node, { $: "Loop" }>, { named, names } = loopSlots(loop)): string {
  const fr = loop.frames;
  const arm = loop.arms[0];
  if (!fr || !arm || loop.arms.length !== 1 || fr.r.hint !== "$r") throw new Error("bend-emit-cl: showFrameLoop takes a loop of one arm with frames, its result variable named $r");
  const sites = fr.sites;
  const many = sites.length > 1;
  const res = [fr.r, ...(fr.rs ?? [])];
  const rs = fr.rs?.map((v) => v.hint);
  const give = (x: Node, own?: string | null): string => {
    if (!rs) return `(yield ${own ?? show(x)})`;
    if (own) return `(yield-values ${own})`;
    return x.$ === "Values" ? `(yield ${x.vals.map(show).join(" ")})` : `(yield-values ${show(x)})`;
  };
  const tail = (x: Node): string => {
    switch (x.$) {
      case "Let":
      case "Match":
      case "BindValues":
        return showSub(x, tail);
      case "Fail":
        return show(x);
      case "Jump": {
        const again = `(again${x.args.map((a) => ` ${show(a)}`).join("")})`;
        if (x.frame === undefined) return again;
        const vals = sites[x.frame]!.saved.map((v) => v.hint);
        return `(cl:progn (save ${many ? `${x.frame} ` : ""}(${vals.join(" ")})) ${again})`;
      }
      default:
        // A choice or a type wrapper can contain a jump; each end is written as an end.
        if (x.$ === "Prim" && x.op === P.if && hasJump(x)) return `(if ${show(x.args[0]!)} ${tail(x.args[1]!)} ${tail(x.args[2]!)})`;
        if (x.$ === "Prim" && x.op === P.the && hasJump(x.args[1]!)) return tail(x.args[1]!);
        return give(x);
    }
  };
  const out = one(showArm(named ? [] : arm.params.map((p) => p.v.hint), arm.body, 1, tail));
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
  const clauses = sites.map((s): Sx => {
    const saved = s.saved.map((v): Sx => {
      const ty = readTy(v.ty);
      return ty === null ? v.hint : [v.hint, one(ty)];
    });
    return ["resume", saved, one(s.ends ? tail(s.hole) : give(s.hole, own(s.hole)))];
  });
  return sx_show(["frame-loop", names, rs ?? "$r", out, ...clauses], 2);
}

// ---- A Loop with Cells ----
export function showCellLoop(loop: Extract<Node, { $: "Loop" }>, { named, names } = loopSlots(loop)): string {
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
        const again = `(again${x.args.map((a) => ` ${show(a)}`).join("")})`;
        return x.cell ? `(cl:progn (collect ${show(x.cell)}) ${again})` : again;
      }
      default:
        // a choice that goes round at one end, and a type said around one: each end is written as an end
        if (x.$ === "Prim" && x.op === P.if && hasJump(x)) return `(if ${show(x.args[0]!)} ${tail(x.args[1]!)} ${tail(x.args[2]!)})`;
        if (x.$ === "Prim" && x.op === P.the && hasJump(x.args[1]!)) return tail(x.args[1]!);
        return `(done ${show(x)})`;
    }
  };
  const out = one(showArm(named ? [] : arm.params.map((p) => p.v.hint), arm.body, 1, tail));
  return `(collect-loop (${names.join(" ")})
    ${sx_show(out, 4)})`;
}

// ---- A Loop with a Buffer ----
export function showBufferLoop(loop: Extract<Node, { $: "Loop" }>, { named, names } = loopSlots(loop)): string {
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
        const writes = (x.pieces ?? []).map((p) => `(${p.char ? "put-char" : "put-string"} ${show(p.e)})`);
        const again = `(again${x.args.map((a) => ` ${show(a)}`).join("")})`;
        return writes.length === 0 ? again : `(cl:progn ${[...writes, again].join(" ")})`;
      }
      default:
        return `(done ${show(x)})`;
    }
  };
  const out = one(showArm(named ? [] : arm.params.map((p) => p.v.hint), arm.body, 1, tail));
  return `(buffer-loop (${names.join(" ")})
    ${sx_show(out, 4)})`;
}
