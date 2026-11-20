import { children } from "../ir/node.ts";
import type { Node, Var } from "../ir/node.ts";
import { FWD_PROG } from "../opt/forward-string.ts";
import { sx_expand_r, sx_pair_into, sx_r_apart, sx_show } from "../opt/frames.ts";
import type { FrameInline } from "../opt/frames.ts";
import { sx_parse } from "../opt/strictness.ts";
import type { Sx } from "../opt/strictness.ts";
import { show, showArm, showSub } from "./print.ts";
// ---- The Printer: a Loop with Frames ----
// The loop keeps its frames on a list, $k. A Jump with a frame pushes the site's saved variables (nil when it saves
// none and the loop has one site), then the site's number when the loop has more than one, sets the slots and goes
// to :loop. A round that ends in a value sets $r and goes to :unwind, which returns $r when $k is empty, and else
// pops the newest frame: the site's number, the saved variables under their own names, and sets $r to the hole.
//
// The text passes that run after this one read a loop in this shape, laid out by sx_show.
//
// Until a pass gives a def a result of several values: when the def is declared to return a pair, and every hole
// reads $r only through tuple-fst and tuple-snd, never under a lambda or a thunk, and ends in a pair being made (seen
// through an inlined function that takes $r), the pair goes through the frames in two variables, $ra and $rb, and one
// tuple is made at the end. That is decided here, on the text of the holes, by the functions the text pass had.

const one = (text: string): Sx => {
  const read = sx_parse(text);
  if (read.length !== 1) throw new Error(`bend-emit-cl: not one form: ${text}`);
  return read[0]!;
};

/** The loop's text; pair: its result goes through the frames as two values. */
export function showFrameLoop(loop: Extract<Node, { $: "Loop" }>, pairRet: boolean, inl: (f: string) => FrameInline | null): { text: string; pair: boolean } {
  const fr = loop.frames;
  const arm = loop.arms[0];
  if (!fr || !arm || loop.arms.length !== 1 || fr.r.hint !== "$r") throw new Error("bend-emit-cl: showFrameLoop takes a loop of one arm with frames, its result variable named $r");
  const sites = fr.sites;
  const many = sites.length > 1;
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
        return `(cl:progn ${rs ? setAll(x) : `(cl:setq $r ${show(x)})`} (cl:go :unwind))`;
    }
  };
  let out = one(showArm(arm.params.map((p) => p.v.hint), arm.body, 1, tail));
  // A function value or a thunk made in a hole that reads the result: it reads this frame's result, so it
  // gets a binding of its own; the loop's variable is set again by the next frame.
  const held = (h: Node): string[] => {
    const res = new Set<Var>([fr.r, ...(fr.rs ?? [])]);
    const out = new Set<string>();
    const walk = (x: Node, under: boolean): void => {
      if (under && x.$ === "Var" && res.has(x.v)) out.add(x.v.hint);
      if (under && (x.$ === "Pass" || x.$ === "Force") && res.has(x.v)) out.add(x.v.hint);
      children(x).forEach((c) => walk(c, under || x.$ === "Lam" || x.$ === "Thunk"));
    };
    walk(h, false);
    return [...out];
  };
  // the hole's value, computed under those bindings; the loop's variables are set outside them
  const own = (h: Node): string | null => {
    const vs = held(h);
    if (vs.length === 0) return null;
    const value = h.$ === "Values" ? `(values ${h.vals.map(show).join(" ")})` : show(h);
    return `(cl:let (${vs.map((v) => `(${v} ${v})`).join(" ")}) ${value})`;
  };
  const texts = sites.map((s) => {
    const o = own(s.hole);
    return one(rs ? (o ? `(cl:multiple-value-setq (${rs.join(" ")}) ${o})` : setAll(s.hole)) : (o ?? show(s.hole)));
  });

  const apart = (h: Sx): Sx | null => {
    const into = sx_pair_into(h, false);
    return into && sx_r_apart(into);
  };
  const holes: Sx[] = [];
  if (pairRet && !rs) {
    for (const h of texts) {
      const expanded = sx_expand_r(h, inl);
      const a = apart(h) ?? (expanded && apart(expanded));
      if (a === null) break;
      holes.push(a);
    }
  }
  const pair = !rs && pairRet && holes.length === sites.length;
  // a value the loop ends in, handed to $ra and $rb
  const ret = (x: Sx): Sx => {
    if (typeof x === "string") return x;
    const [h, s, g] = x;
    if (h === "cl:progn" && x.length === 3 && typeof s !== "string" && s![0] === "cl:setq" && s![1] === "$r" && typeof g !== "string" && g![1] === ":unwind") return ["cl:progn", sx_pair_into(s![2]!, true)!, g!];
    return x.map(ret);
  };
  if (pair) out = ret(out);
  const step = (i: number): Sx => {
    const fill: Sx = pair ? holes[i]! : rs ? texts[i]! : ["cl:setq", "$r", texts[i]!];
    const names = sites[i]!.saved.map((v) => v.hint);
    if (names.length === 0) return many ? fill : ["cl:progn", ["cl:pop", "$k"], fill];
    return ["let*", [...names].reverse().map((v) => [v, ["cl:pop", "$k"]]), fill];
  };
  const unwind: Sx = many ? ["cl:case", ["cl:pop", "$k"], ...sites.map((_, i) => [i === sites.length - 1 ? "cl:t" : String(i), step(i)])] : step(0);
  const vars: Sx[] = rs ? [["$k", "nil"], ...rs.map((v): Sx => [v, "nil"])] : pair ? [["$k", "nil"], ["$ra", "nil"], ["$rb", "nil"]] : [["$k", "nil"], ["$r", "nil"]];
  const result: Sx = rs ? ["values", ...rs] : pair ? ["make-tuple", "$ra", "$rb"] : "$r";
  return { text: sx_show(["cl:prog", vars, ":loop", out, ":unwind", ["cl:when", ["cl:null", "$k"], ["cl:return", result]], unwind, ["cl:go", ":unwind"]], 2), pair };
}

// ---- A Loop with a Buffer ----
// The buffer is $fb, written below $fp. A Jump writes its pieces (bfwd-con a character, bfwd-append a string), sets
// the slots and goes to :loop; a round that ends in a value returns the buffer joined in front of it (bfwd-done).
// The String Peel Pass reads a loop in this shape, FWD_PROG and the declaration under it to the letter.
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
