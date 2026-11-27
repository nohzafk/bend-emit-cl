import { binds, find } from "../ir/node.ts";
import type { Node, Of } from "../ir/node.ts";

/** Why the arm needs fresh aliases of positional slots on each round. */
export function positionalSlotReasons(loop: Of<"Loop">) {
  const arm = loop.arms[0]!;
  const symbol = (s: string) => s.toUpperCase();
  const params = arm.params.map(({ v }) => symbol(v.hint));
  const names = new Set(params);
  const slots = params.map((_, i) => "$" + i);
  const oldNames = new Set(slots.filter((s) => !names.has(s)));
  const sites = loop.frames?.sites ?? [];
  const bodies = [arm.body, ...sites.map((s) => s.hole)];
  const reads = (n: Node, syms: Set<string>) =>
    find(n, (x) => x.$ === "Var" && syms.has(symbol(x.v.hint)));
  const captured = bodies.some((body) => find(body, (n) => n.$ === "Lam" && reads(n.body, names)));
  const rebound = sites.some((s) => s.saved.some((v) => names.has(symbol(v.hint)))) ||
    bodies.some((body) => find(body, (n) => binds(n).some((v) => names.has(symbol(v.hint)))));
  const locals = loop.frames ? ["$k", loop.frames.r.hint, ...(loop.frames.rs ?? []).map((v) => v.hint)]
    : loop.cells ? ["$head", "$last", "$r", "$cell"] : loop.buffer ? ["$fb", "$fp"] : [];
  const conflicting = names.size !== params.length || locals.some((s) => names.has(symbol(s)));
  // A renamed entry slot is in scope in the own-slot initializers. Inside a round,
  // an old slot reference or an alias shadowing a later old slot can depend on its spelling.
  const entry = params.length - (loop.own ?? 0);
  const initNames = new Set([...slots.slice(0, entry), ...params.slice(0, entry)]);
  const positional = params.some((s, i) => slots.indexOf(s) > i) ||
    bodies.some((body) => reads(body, oldNames)) ||
    sites.some((s) => s.saved.some((v) => oldNames.has(symbol(v.hint)))) ||
    loop.inits.slice(entry).some((init) => reads(init, initNames));
  return { captured, rebound, conflicting, positional };
}

/** The names shared by the function header, declarations and the loop's assignments. */
export function loopSlots(loop: Of<"Loop">) {
  const arm = loop.arms[loop.entry]!;
  const named = loop.arms.length === 1 && !Object.values(positionalSlotReasons(loop)).some(Boolean);
  return { named, names: arm.params.map(({ v }, i) => named ? v.hint : "$" + i) };
}

