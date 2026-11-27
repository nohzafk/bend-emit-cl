import * as Bend from "../vendor/bend/bend2/bend.ts";

export type HTerm = Bend.HTerm;
export type Name = Bend.Name;
export type Of<K> = Extract<HTerm, { $: K }>;
export type Dom = [Bend.Quant, Name, HTerm];
export type Row = [HTerm, number, number, number];
export type Open = { ps: Of<"Var">[]; b: HTerm };
export type Native = Record<Name, { intr: string; elim?: string[]; cond?: string }>;

export interface Spine {
  h: HTerm;
  t: HTerm;
  all: HTerm[];
  args: HTerm[];
  live: boolean[];
  tld: Bend.TLD | undefined;
  k: Name | null;
  xs: HTerm[];
  b?: boolean;
}

export interface Fun {
  n: number;
  h: HTerm | null;
  live: Dom[];
  ret: HTerm;
}

export interface Scope {
  def: Name;
  fresh: Map<string, number>;
  binds: [string, string][];
}

export const CLO_APPLY = "Clo~apply";
export const FV0 = new Set<number>();
export const PROBES: Of<"Var">[] = [];

export function probe(k: Name): Of<"Var"> {
  const p = Bend.Var(k, PROBES.length) as Of<"Var">;
  PROBES.push(p);
  return p;
}

export const DUMMY = probe("~");

export function die(m: string): never {
  throw new Error("bend-emit-cl: " + m);
}

export function memo<K, V>(
  m: { get(k: K): V | undefined; set(k: K, v: V): void },
  k: K,
  f: (k: K) => V,
): V {
  let v = m.get(k);
  if (v === undefined) {
    m.set(k, (v = f(k)));
  }
  return v;
}

export function tpl(t: string, xs: string[]): string {
  return t.replace(/\$(\d)/g, (_, i) => xs[Number(i)]);
}
