// Program templates for the conformance harness's generated variants (test/variants.ts).
//
// A variant is (template, settings, seed). Each template is a function from its settings
// and a seeded random source to a complete Bend core: one file, or for `module` a main file
// and the modules it imports. Settings are named fields whose values are listed from the
// smallest or simplest to the largest; the seed picks only constants (numbers added,
// thresholds, characters appended). A variant's name,
//   <template>:<setting>=<value>,...:<seed>
// written into the header of every file it writes, is enough to write it again byte for
// byte (`bun test/variants.ts --write <name> <dir>`).
//
// Every program a template writes must pass bend's checker; one bend rejects is a fault of
// the template (test/variants.ts reports it as GENERATOR FAULT).

export type Settings = Record<string, string>;
export type Template = {
  id: string;
  about: string;
  // each setting with its values, smallest first
  settings: [string, string[]][];
  // the files of the core, by path relative to its directory; the main file is `${id}.bend`
  write(s: Settings, rnd: () => number): Record<string, string>;
};

// mulberry32, as test/conformance.ts draws its inputs
export function rng(seed: number): () => number {
  let rs = seed >>> 0 || 1;
  return () => {
    rs = (rs + 0x6d2b79f5) >>> 0;
    let t = rs;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const below = (rnd: () => number, n: number) => Math.floor(rnd() * n);
const lines = (...xs: (string | false | null | undefined)[]) => xs.filter((x): x is string => typeof x === "string").join("\n");

// ---- untaken: a branch whose untaken arm holds work that must not run ----
// sel(c, x, n) branches on c; one arm is fast, the other is work(n, x), which loops n
// times (spin), recurses n deep (deep), or computes 2^n, past the Lisp's immediate Nat
// cap for a large n (overflow). run passes n = size(c): small when c selects the slow
// arm, huge when it does not, so the slow arm, taken, is cheap, and untaken, would hang
// or fail if evaluated. With inarg=yes the branch is in choose(c, a, b), and the slow
// work is the argument choose does not use on that path.
const untaken: Template = {
  id: "untaken",
  about: "a branch whose untaken arm holds work that is very slow or fails",
  settings: [
    ["form", ["match-bool", "pick", "match-list", "match-maybe"]],
    ["slow", ["second", "first"]],
    ["cond", ["param", "computed"]],
    ["work", ["spin", "deep", "overflow"]],
    ["inarg", ["no", "yes"]],
  ],
  write(s, rnd) {
    const K = 1 + below(rnd, 99);
    const T = 1 + below(rnd, 20);
    const SMALL = below(rnd, 4);
    const HUGE = s.work === "overflow" ? "100n" : "4000000000n";
    const kind = s.form === "match-list" ? "list" : s.form === "match-maybe" ? "maybe" : "bool";
    const S = { bool: "Bool", list: "List<&2, U32>", maybe: "Maybe<&2, U32>" }[kind];
    // the patterns of the first and second arm: binding h, and binding nothing
    const pat = { bool: ["True{}", "False{}"], list: ["[]", "h <> t"], maybe: ["None{}", "Some{h}"] }[kind];
    const pat_ = { bool: ["True{}", "False{}"], list: ["[]", "_ <> _"], maybe: ["None{}", "Some{_}"] }[kind];
    const slowAt = s.slow === "first" ? 0 : 1;
    const work = {
      spin: lines("def work(n: Nat, +acc: U32) -> U32:", "  match n:", "    case 0n:", "      acc", "    case 1n+p:", "      work(p, (acc + 1 : U32))"),
      deep: lines("def work(n: Nat, +x: U32) -> U32:", "  match n:", "    case 0n:", "      x", "    case 1n+p:", "      (work(p, x) + 1 : U32)"),
      overflow: lines("def pow2(k: Nat) -> Nat:", "  match k:", "    case 0n:", "      1n", "    case 1n+p:", "      Nat.mul(2n, pow2(p))", "", "def work(n: Nat, +x: U32) -> U32:", "  (U32.from_nat(pow2(n)) + x : U32)"),
    }[s.work];
    const size = lines(`def size(c: ${S}) -> Nat:`, "  match c:", ...[0, 1].flatMap((a) => [`    case ${pat_[a]}:`, `      ${a === slowAt ? `${SMALL}n` : HUGE}`]));
    // an arm's expression; h is bound in the second arm of a list or a Maybe
    const fast = (a: number, h: boolean) => (h && a === 1 && kind !== "bool" ? `((h + x : U32) + ${K} : U32)` : `(x + ${K} : U32)`);
    const arm = (a: number, h: boolean) => (a === slowAt ? "work(n, x)" : fast(a, h));
    const branch = (sc: string, a: string, b: string, pats: string[]) => (s.form === "pick" ? [`  Bool.pick(U32, ${sc}, ${a}, ${b})`] : ["  match c:", `    case ${pats[0]}:`, `      ${a}`, `    case ${pats[1]}:`, `      ${b}`]);
    const sel =
      s.inarg === "yes" ? lines(`def choose(c: ${S}, a: U32, b: U32) -> U32:`, ...branch("c", "a", "b", pat_), "", `def sel(c: ${S}, +x: U32, n: Nat) -> U32:`, `  choose(c, ${arm(0, false)}, ${arm(1, false)})`) : lines(`def sel(c: ${S}, +x: U32, n: Nat) -> U32:`, ...branch("c", arm(0, true), arm(1, true), pat));
    const mk = kind === "bool" ? null : lines(`def mk(c: Bool, +x: U32) -> ${S}:`, "  match c:", "    case True{}:", `      ${kind === "list" ? "[]" : "None{}"}`, "    case False{}:", `      ${kind === "list" ? `[x, ${K}]` : "Some{x}"}`);
    const run = s.cond === "param" ? lines(`def run(+c: ${S}, +x: U32) -> U32:`, "  sel(c, x, size(c))") : lines("def run(+x: U32) -> U32:", `  +c = ${kind === "bool" ? `U32.is_lt(x, ${T})` : `mk(U32.is_lt(x, ${T}), x)`}`, "  sel(c, x, size(c))");
    return {
      "untaken.bend": lines(
        "import Base",
        "",
        "# work and sel are public too: their counts stay small",
        "# conformance: nat-max 30",
        // bend's interpreter takes seconds for 2^20, and overflows its stack on 2^30
        s.work === "overflow" && "# conformance: nat-max 8 pow2 work sel",
        "",
        work,
        "",
        size,
        "",
        sel,
        "",
        mk,
        mk && "",
        run,
        "",
      ),
    };
  },
};

// ---- pairs: a linear pair carried by a loop or a closure ----
// T is A0 & A1 & ... (depth + 1 components), or with shape=left (U32 & A0) & A1 & ...;
// each round updates every component. loop: go takes the pair apart and passes the
// next one; lambda: a lambda that captures it is called; fnvalue: a function returns a
// lambda that captures it; loop-lambda: each round of go goes through such a lambda.
const ELEMS = ["u32", "nat", "string", "list", "pair"];
const pairs: Template = {
  id: "pairs",
  about: "a linear pair carried by a self-recursive loop, captured by a lambda, or returned through a function value",
  settings: [
    ["depth", ["1", "2", "3"]],
    ["elem", ["u32", "nat", "string", "list", "pair", "mixed"]],
    ["shape", ["right", "left"]],
    ["carrier", ["loop", "lambda", "fnvalue", "loop-lambda"]],
  ],
  write(s, rnd) {
    const n = Number(s.depth) + 1;
    const es = Array.from({ length: n }, () => (s.elem === "mixed" ? ELEMS[below(rnd, ELEMS.length)] : s.elem));
    const M = 2 + below(rnd, 8);
    const CH = ["a", "z", "-", "é"][below(rnd, 4)];
    const ty = (e: string) => ({ u32: "U32", nat: "Nat", string: "String", list: "List<&2, U32>", pair: "(U32 & U32)" })[e]!;
    const tys = es.map(ty);
    const left = s.shape === "left";
    const T = left ? [`(U32 & ${tys[0]})`, ...tys.slice(1)].join(" & ") : tys.join(" & ");
    const upd = es.map((e, k) => {
      const body = {
        u32: [`((v * ${M} : U32) + i : U32)`],
        // not i as a Nat: bend's interpreter overflows its stack on U32.to_nat of a large U32
        nat: [`(v + ${M}n : Nat)`],
        string: [`String.append(v, "${CH}")`],
        list: ["i <> v"],
        pair: ["(a, b) = v", "(b, (a + i : U32))"],
      }[e]!;
      return lines(`def upd${k}(+i: U32, v: ${tys[k]}) -> ${tys[k]}:`, ...body.map((l) => "  " + l));
    });
    const xs = es.map((_, k) => `x${k}`);
    const take = left ? [`((t, x0), ${xs.slice(1).join(", ")}) = r`] : [`(${xs.join(", ")}) = r`];
    const ups = es.map((_, k) => `upd${k}(i, x${k})`);
    const next = left ? `(((t + 1 : U32), ${ups[0]}), ${ups.slice(1).join(", ")})` : `(${ups.join(", ")})`;
    const step = lines(`def step(+i: U32, r: ${T}) -> ${T}:`, ...[...take, next].map((l) => "  " + l));
    const mk = lines(`def mk(${xs.map((x, k) => `${x}: ${tys[k]}`).join(", ")}) -> ${T}:`, `  ${left ? `((0, x0), ${xs.slice(1).join(", ")})` : `(${xs.join(", ")})`}`);
    const apply = lines(`def apply(f: U32 -> ${T}, +k: U32) -> ${T}:`, "  f(k)");
    const goHead = [`def go(n: Nat, r: ${T}, +i: U32) -> ${T}:`, "  match n:", "    case 0n:", "      r", "    case 1n+p:"];
    const runHead = `def run(n: Nat, ${xs.map((x, k) => `${x}: ${tys[k]}`).join(", ")}) -> ${T}:`;
    const parts: (string | null)[] = [...upd, step, mk];
    switch (s.carrier) {
      case "loop":
        parts.push(lines(...goHead, ...take.map((l) => "      " + l), `      go(p, ${next}, (i + 1 : U32))`));
        parts.push(lines(runHead, `  go(n, mk(${xs.join(", ")}), 0)`));
        break;
      case "lambda":
        parts.push(apply);
        parts.push(lines(runHead, `  r = mk(${xs.join(", ")})`, "  apply((k: U32) => step(k, r), U32.from_nat(n))"));
        break;
      case "fnvalue":
        parts.push(lines(`def wrap(r: ${T}) -> U32 -> ${T}:`, "  (k: U32) => step(k, r)"));
        parts.push(lines(runHead, `  wrap(mk(${xs.join(", ")}))(U32.from_nat(n))`));
        break;
      case "loop-lambda":
        parts.push(apply);
        parts.push(lines(...goHead, "      go(p, apply((k: U32) => step(k, r), i), (i + 1 : U32))"));
        parts.push(lines(runHead, `  go(n, mk(${xs.join(", ")}), 0)`));
        break;
    }
    return { "pairs.bend": ["import Base", "", "# conformance: nat-max 30", "", parts.join("\n\n"), ""].join("\n") };
  },
};

// ---- once: a value used at most once, consumed differently on each branch ----
// V is an `is Type` record R{n: U32, p: P}, a linear pair U32 & P, or an Array<P>; br(s,
// v, k) has one arm per constructor of Sel, and arm b does OPS[(b + rot) mod 4] to v:
//   take     take it apart and make a new one through another function
//   pass     pass it whole to bump, which takes it apart and makes it again
//   update   take it apart and make it again with a field changed (an Array: set a slot)
//   rebuild  take it apart and make it again as it was
// With loop=yes, go runs br n times, its Sel drawn from the round's number.
const OPS = ["take", "pass", "update", "rebuild"];
const once: Template = {
  id: "once",
  about: "an affine value (an is-Type record, a linear pair, an Array) consumed differently on each branch",
  settings: [
    ["kind", ["rec", "pair", "array"]],
    ["branches", ["2", "3", "4"]],
    ["rot", ["0", "1", "2", "3"]],
    ["payload", ["u32", "string", "list"]],
    ["loop", ["no", "yes"]],
  ],
  write(s, rnd) {
    const NB = Number(s.branches);
    const rot = Number(s.rot);
    const M = 2 + below(rnd, 8);
    const CH = ["a", "+", "ü"][below(rnd, 3)];
    const P = { u32: "U32", string: "String", list: "List<&2, U32>" }[s.payload]!;
    const ctors = ["Sa", "Sb", "Sc", "Sd"].slice(0, NB);
    const V = { rec: "R", pair: `U32 & ${P}`, array: `Array<${P}>` }[s.kind]!;
    const payload = lines(
      `def pk(+k: U32) -> ${P}:`,
      `  ${{ u32: "k", string: "U32.show(k)", list: "[k]" }[s.payload]}`,
      "",
      `def pinc(+k: U32, v: ${P}) -> ${P}:`,
      `  ${{ u32: "(v + k : U32)", string: `String.append(v, "${CH}")`, list: "k <> v" }[s.payload]}`,
      ...(s.payload === "list" ? ["", "def lsum(xs: List<&2, U32>) -> U32:", "  match xs:", "    case []:", "      0", "    case x <> t:", "      (x + lsum(t) : U32)"] : []),
      "",
      `def psum(v: ${P}) -> U32:`,
      `  ${{ u32: "v", string: "U32.from_nat(String.length(v))", list: "lsum(v)" }[s.payload]}`,
    );
    // per kind: its type's definitions, the four operations on v, and a fresh value of k and p
    const k3 = "(n * 3 : U32)";
    const k2 = "((n * 2 : U32) + k : U32)";
    const per = {
      rec: {
        defs: lines("type R is Type:", `  R{n: U32, p: ${P}}`, "", `def mkr(p: ${P}, +n: U32) -> R:`, "  R{n, p}", "", "def bump(o: R, +k: U32) -> R:", "  R{+n, p} = o", `  R{${k3}, pinc(k, p)}`, "", `def out(o: R) -> U32 & ${P}:`, "  R{+n, p} = o", "  (n, p)"),
        ops: {
          take: ["R{+n, p} = v", `mkr(pinc(n, p), ${k2})`],
          pass: ["bump(v, k)"],
          update: ["R{+n, p} = v", "R{(n + k : U32), p}"],
          rebuild: ["R{n, p} = v", "R{n, p}"],
        },
        make: "R{k, p}",
      },
      pair: {
        defs: lines(`def mkp(p: ${P}, +n: U32) -> U32 & ${P}:`, "  (n, p)", "", `def bump(o: U32 & ${P}, +k: U32) -> U32 & ${P}:`, "  (+n, p) = o", `  (${k3}, pinc(k, p))`, "", `def out(o: U32 & ${P}) -> U32 & ${P}:`, "  o"),
        ops: {
          take: ["(+n, p) = v", `mkp(pinc(n, p), ${k2})`],
          pass: ["bump(v, k)"],
          update: ["(+n, p) = v", "((n + k : U32), p)"],
          rebuild: ["(n, p) = v", "(n, p)"],
        },
        make: "(k, p)",
      },
      array: {
        // a read's pair is taken apart by a def of its own: a match cannot scrutinize a call
        defs: lines(
          `def bump.of(+k: U32, r: Array<${P}> & ${P}) -> Array<${P}>:`,
          "  (a, x) = r",
          `  Array.set(${P}, a, 1, pinc(k, x))`,
          "",
          `def bump(o: Array<${P}>, +k: U32) -> Array<${P}>:`,
          `  bump.of(k, Array.get(${P}, o, 1))`,
          "",
          `def take.of(+k: U32, r: Array<${P}> & ${P}) -> Array<${P}>:`,
          "  (a, x) = r",
          `  Array.new(${P}, 1n, pinc(k, x))`,
          "",
          `def back.of(r: Array<${P}> & ${P}) -> Array<${P}>:`,
          "  (a, x) = r",
          `  Array.set(${P}, a, 0, x)`,
          "",
          `def out.two(+s: U32, r: Array<${P}> & ${P}) -> U32 & ${P}:`,
          "  (b, y) = r",
          "  (s, y)",
          "",
          `def out.of(r: Array<${P}> & ${P}) -> U32 & ${P}:`,
          "  (a, x) = r",
          `  out.two(psum(x), Array.get(${P}, a, 1))`,
          "",
          `def out(o: Array<${P}>) -> U32 & ${P}:`,
          `  out.of(Array.get(${P}, o, 0))`,
        ),
        ops: {
          take: [`take.of(k, Array.get(${P}, v, 1))`],
          pass: ["bump(v, k)"],
          update: [`Array.set(${P}, v, 0, pk((k * ${M} : U32)))`],
          rebuild: [`back.of(Array.get(${P}, v, 0))`],
        },
        make: `Array.set(${P}, Array.new(${P}, 1n, pk(k)), 1, p)`,
      },
    }[s.kind]!;
    const sel = lines("type Sel is Data:", ...ctors.map((c) => `  ${c}{}`));
    const br = lines(`def br(s: Sel, v: ${V}, +k: U32) -> ${V}:`, "  match s:", ...ctors.flatMap((c, b) => [`    case ${c}{}:`, ...(per.ops as Record<string, string[]>)[OPS[(b + rot) % 4]].map((l) => "      " + l)]));
    const parts = [payload, sel, per.defs, br];
    if (s.loop === "yes") {
      let chain = `${ctors[NB - 1]}{}`;
      for (let b = NB - 2; b >= 0; b--) chain = `Bool.pick(Sel, U32.is_eq(m, ${b}), ${ctors[b]}{}, ${chain})`;
      parts.push(lines("def sel_of(+i: U32) -> Sel:", `  +m = (i % ${NB} : U32)`, `  ${chain}`));
      parts.push(lines(`def go(n: Nat, v: ${V}, +i: U32) -> ${V}:`, "  match n:", "    case 0n:", "      v", "    case 1n+q:", "      go(q, br(sel_of(i), v, i), (i + 1 : U32))"));
      parts.push(lines(`def run(n: Nat, +k: U32, p: ${P}) -> U32 & ${P}:`, `  out(go(n, ${per.make}, k))`));
    } else {
      parts.push(lines(`def run(s: Sel, +k: U32, p: ${P}) -> U32 & ${P}:`, `  out(br(s, ${per.make}, k))`));
    }
    return { "once.bend": ["import Base", "", "# conformance: nat-max 30", "", parts.join("\n\n"), ""].join("\n") };
  },
};

// ---- module: a call into another module ----
// module.bend imports lib.bend (dir=sub: sub/lib.bend) and calls it; with hops=2, lib
// imports deep.bend beside it, which holds the definitions lib passes on. What crosses:
//   pair     a linear pair, returned whole and taken apart by the caller
//   record   an `is Type` record of the other module, made by the caller and bumped
//   fnvalue  a closure returned by the callee, and a lambda passed to it
//   unused   an argument the callee's parameter does not use on one path (slow work, as in untaken)
const mod: Template = {
  id: "module",
  about: "a call into another local module",
  settings: [
    ["cross", ["pair", "record", "fnvalue", "unused"]],
    ["hops", ["1", "2"]],
    ["dir", ["same", "sub"]],
  ],
  write(s, rnd) {
    const K = 1 + below(rnd, 99);
    const SMALL = below(rnd, 4);
    const two = s.hops === "2";
    const dir = s.dir === "sub" ? "sub/" : "";
    // the module that owns the definitions: deep with hops=2, else lib
    const own: string[] = [];
    const lib: string[] = [];
    const main: string[] = [];
    let mainImportsOwner = false;
    switch (s.cross) {
      case "pair":
        own.push(lines("def split(+x: U32, s: String) -> U32 & String:", `  ((x + ${K} : U32), String.append(s, "!"))`));
        // a pair a call returns is taken apart by a def of its own: a match cannot scrutinize a call
        if (two) {
          lib.push(lines("def again(r: U32 & String) -> U32 & String:", "  (a, b) = r", '  ((a * 2 : U32), String.append(b, "?"))'));
          lib.push(lines("def split(x: U32, s: String) -> U32 & String:", "  again(D.split(x, s))"));
        }
        main.push(lines("def run(x: U32, s: String) -> U32 & String:", "  L.split(x, s)"));
        main.push(lines("def total.of(r: U32 & String) -> U32:", "  (a, b) = r", "  (a + U32.from_nat(String.length(b)) : U32)"));
        main.push(lines("def total(x: U32, s: String) -> U32:", "  total.of(L.split(x, s))"));
        break;
      case "record":
        own.push(lines("type R is Type:", "  R{n: U32, s: String}"));
        own.push(lines("def bump(o: R, +k: U32) -> R:", "  R{+n, s} = o", '  R{(n + k : U32), String.append(s, "r")}'));
        if (two) lib.push(lines("def bump(o: D.R, +k: U32) -> D.R:", `  D.bump(D.bump(o, k), ${K})`));
        mainImportsOwner = two;
        {
          const O = two ? "D" : "L";
          main.push(lines(`def run(+k: U32, s: String) -> ${O}.R:`, `  L.bump(${O}.R{k, s}, k)`));
          main.push(lines(`def size(o: ${O}.R) -> U32:`, `  ${O}.R{+n, s} = o`, "  (n + U32.from_nat(String.length(s)) : U32)"));
        }
        break;
      case "fnvalue":
        own.push(lines("def adder(+k: U32) -> U32 -> U32:", `  (x: U32) => ((x + k : U32) + ${K} : U32)`));
        own.push(lines("def apply(f: U32 -> U32, x: U32) -> U32:", "  f(x)"));
        if (two) {
          lib.push(lines("def adder(k: U32) -> U32 -> U32:", "  D.adder((k * 2 : U32))"));
          lib.push(lines("def apply(f: U32 -> U32, x: U32) -> U32:", "  D.apply(f, (x + 1 : U32))"));
        }
        main.push(lines("def run(k: U32, x: U32) -> U32:", "  L.adder(k)(x)"));
        main.push(lines("def back(+k: U32, x: U32) -> U32:", "  L.apply((y: U32) => (y * k : U32), x)"));
        break;
      case "unused":
        own.push(lines("def either(c: Bool, a: U32, b: U32) -> U32:", "  match c:", "    case True{}:", "      a", "    case False{}:", "      b"));
        if (two) lib.push(lines("def either(c: Bool, a: U32, b: U32) -> U32:", "  D.either(c, a, b)"));
        // work and size are lib's in either case
        (two ? lib : own).push(lines("def work(n: Nat, +acc: U32) -> U32:", "  match n:", "    case 0n:", "      acc", "    case 1n+p:", "      work(p, (acc + 1 : U32))"), lines("def size(c: Bool) -> Nat:", "  match c:", "    case True{}:", "      4000000000n", "    case False{}:", `      ${SMALL}n`));
        main.push(lines("def run(+c: Bool, +x: U32) -> U32:", `  L.either(c, (x + ${K} : U32), L.work(L.size(c), x))`));
        break;
    }
    const file = (imports: string[], defs: string[]) => ["import Base", ...imports, "", defs.join("\n\n"), ""].join("\n");
    const out: Record<string, string> = {};
    if (two) {
      out[`${dir}deep.bend`] = file([], own);
      out[`${dir}lib.bend`] = file(["import ./deep.bend as D"], lib);
    } else out[`${dir}lib.bend`] = file([], own);
    out["module.bend"] = file([`import ./${dir}lib.bend as L`, ...(mainImportsOwner ? [`import ./${dir}deep.bend as D`] : [])], main);
    return out;
  },
};

// ---- build: a string built one character at a time in front of what came before ----
// form=loop: go puts ch(i) in front of an accumulator it reads only at its return (the
// String Builder Loop Pass, toBuilder); with accs=2, a second accumulator beside it.
// form=fwd: go puts ch(i) (accs=2: and a second character) in front of its call on the
// rest, SCon{c, go(..)} (the Forward String Pass, fwdCl), and returns the start at the end.
// start: what the string starts as: "", a short literal, or a few characters skipped
// into a long literal (a short slice of a long string). chars: the characters' kind,
// ASCII, two bytes or four in UTF-8, always Unicode scalars. reads=twice: the return
// reads the accumulator (the start) twice. wrap=pair: the result is in a pair, made by
// the loop itself (form=loop) or by its caller (form=fwd).
const build: Template = {
  id: "build",
  about: "a string built one character at a time in front of an accumulator or of a call on the rest",
  settings: [
    ["start", ["empty", "short", "slice"]],
    ["chars", ["ascii", "two", "four"]],
    ["reads", ["once", "twice"]],
    ["accs", ["1", "2"]],
    ["form", ["loop", "fwd"]],
    ["wrap", ["no", "pair"]],
  ],
  write(s, rnd) {
    const [B, R] = {
      ascii: [33 + below(rnd, 10), 64],
      two: [0x80 + below(rnd, 0x100), 0x300],
      four: [0x10000 + below(rnd, 0x1000), 0x800],
    }[s.chars]!;
    const D = 1 + below(rnd, 50);
    const PIECES = ["a", "q", "Z", "-", "é", "ж"];
    const SHORT = Array.from({ length: 1 + below(rnd, 4) }, () => PIECES[below(rnd, PIECES.length)]).join("");
    const LEN = 70 + below(rnd, 20);
    const LONG = Array.from({ length: LEN }, () => "abcdefghij"[below(rnd, 10)]).join("");
    const KEEP = 1 + below(rnd, 4);
    const start = { empty: '""', short: `"${SHORT}"`, slice: `skip(${LEN - KEEP}n, "${LONG}")` }[s.start]!;
    const twice = s.reads === "twice";
    const two = s.accs === "2";
    const pair = s.wrap === "pair";
    const pl = twice ? "+" : "";
    const parts: string[] = [];
    if (s.start === "slice") parts.push(lines("def skip(n: Nat, s: String) -> String:", "  match n:", "    case 0n:", "      s", "    case 1n+p:", "      match s:", "        case SNil{}:", "          SNil{}", "        case SCon{_, t}:", "          skip(p, t)"));
    parts.push(lines("def ch(+i: U32) -> Char:", `  Char.from_u32((${B} + (i % ${R} : U32) : U32))`));
    if (s.form === "loop") {
      const res = two ? (twice ? "String.append(String.append(acc, acc2), String.append(acc2, acc))" : "String.append(acc, acc2)") : twice ? "String.append(acc, acc)" : "acc";
      const RT = pair ? "String & U32" : "String";
      parts.push(lines(`def go(n: Nat, +i: U32, ${pl}acc: String${two ? `, ${pl}acc2: String` : ""}) -> ${RT}:`, "  match n:", "    case 0n:", `      ${pair ? `(${res}, i)` : res}`, "    case 1n+p:", `      go(p, (i + 1 : U32), SCon{ch(i), acc}${two ? `, SCon{ch((i + ${D} : U32)), acc2}` : ""})`));
      parts.push(lines(`def run(n: Nat, +k: U32) -> ${RT}:`, `  go(n, k, ${start}${two ? `, ${start}` : ""})`));
    } else {
      const call = "go(p, (i + 1 : U32), start)";
      parts.push(lines(`def go(n: Nat, +i: U32, ${pl}start: String) -> String:`, "  match n:", "    case 0n:", `      ${twice ? "String.append(start, start)" : "start"}`, "    case 1n+p:", `      ${two ? `SCon{ch(i), SCon{ch((i + ${D} : U32)), ${call}}}` : `SCon{ch(i), ${call}}`}`));
      parts.push(pair ? lines("def run(n: Nat, +k: U32) -> String & U32:", `  (go(n, k, ${start}), k)`) : lines("def run(n: Nat, +k: U32) -> String:", `  go(n, k, ${start})`));
    }
    // bend's interpreter overflows its stack on a forward recursion in the thousands
    return { "build.bend": ["import Base", "", "# conformance: nat-max 300", "", parts.join("\n\n"), ""].join("\n") };
  },
};

// ---- reuse: an `is Type` record (or an Array) taken apart and made again ----
// The Cell Reuse Pass fills in the record bump takes apart instead of making a
// new one; with maker=twin, bump ends in a call of add, a maker, and calls add's twin
// with its cell. kind=array: an Array updated by Array.set instead. ctor=other: the
// constructor is named Mk, not R. field=array: the record holds an Array too. bind=two:
// run binds x and y to two records (arrays) of the same text, bumps x and reads y, which
// must not change; init says whether that text is a call of mk or the constructor (an
// Array.new) itself. carry=loop: the record goes round a loop, bumped each round.
const reuse: Template = {
  id: "reuse",
  about: "an is-Type record or an Array taken apart and made again, two of the same text bound at once",
  settings: [
    ["kind", ["rec", "array"]],
    ["ctor", ["same", "other"]],
    ["field", ["u32", "array"]],
    ["bind", ["one", "two"]],
    ["init", ["call", "literal"]],
    ["carry", ["direct", "loop"]],
    ["maker", ["make", "twin"]],
  ],
  write(s, rnd) {
    const M = 2 + below(rnd, 8);
    const K = 1 + below(rnd, 99);
    const rec = s.kind === "rec";
    const C = s.ctor === "same" ? "R" : "Mk";
    const arr = s.field === "array";
    const T = rec ? "R" : "Array<U32>";
    const parts: string[] = [];
    let lit: (k: string) => string;
    if (rec) {
      lit = (k) => `{${C}{${k}, 0${arr ? `, Array.new(U32, 1n, ${k})` : ""}} : R}`;
      const pat = `${C}{+n, +w${arr ? ", a" : ""}}`;
      const remake = (n: string, w: string, x: string) => `${C}{${n}, ${w}${arr ? `, Array.set(U32, a, 1, ${x})` : ""}}`;
      parts.push(lines("type R is Type:", `  ${C}{n: U32, w: U32${arr ? ", a: Array<U32>" : ""}}`));
      parts.push(lines("def mk(+k: U32) -> R:", `  ${C}{k, 0${arr ? ", Array.new(U32, 1n, k)" : ""}}`));
      if (s.maker === "make") parts.push(lines("def bump(o: R, +b: U32) -> R:", `  ${pat} = o`, `  ${remake("n", "(w + b : U32)", "(n + b : U32)")}`));
      else {
        parts.push(lines("def add(o: R, +x: U32) -> R:", `  ${pat} = o`, `  ${remake("n", "(w + x : U32)", "(n + x : U32)")}`));
        parts.push(lines("def bump(o: R, +b: U32) -> R:", `  ${pat} = o`, `  add(${C}{(n + ${M} : U32), w${arr ? ", a" : ""}}, b)`));
      }
      if (arr) parts.push(lines("def fin(+n: U32, +w: U32, r: Array<U32> & U32) -> U32:", "  (a, +x) = r", "  ((n + (w * 1000 : U32) : U32) + (x * 7 : U32) : U32)"), lines("def out(o: R) -> U32:", `  ${C}{+n, +w, a} = o`, "  fin(n, w, Array.get(U32, a, 1))"));
      else parts.push(lines("def out(o: R) -> U32:", `  ${C}{+n, +w} = o`, "  (n + (w * 1000 : U32) : U32)"));
    } else {
      lit = (k) => `Array.new(U32, 1n, ${k})`;
      parts.push(lines("def mk(+k: U32) -> Array<U32>:", "  Array.new(U32, 1n, k)"));
      parts.push(lines("def bump(a: Array<U32>, +b: U32) -> Array<U32>:", `  Array.set(U32, a, 0, (b * ${M} : U32))`));
      parts.push(lines("def fin(r: Array<U32> & U32) -> U32:", "  (a, +x) = r", "  x"));
      parts.push(lines("def out(a: Array<U32>) -> U32:", "  fin(Array.get(U32, a, 0))"));
    }
    const loop = s.carry === "loop";
    if (loop) parts.push(lines(`def go(n: Nat, o: ${T}, +b: U32) -> ${T}:`, "  match n:", "    case 0n:", "      o", "    case 1n+p:", "      go(p, bump(o, b), (b + 1 : U32))"));
    const step = (o: string) => (loop ? `go(n, ${o}, b)` : `bump(${o}, b)`);
    const make = s.init === "call" ? `mk((k + ${K} : U32))` : lit(`(k + ${K} : U32)`);
    const head = `def run(${loop ? "n: Nat, " : ""}+k: U32, +b: U32) -> U32:`;
    if (s.bind === "one") parts.push(lines(head, `  out(${step(make)})`));
    else {
      parts.push(lines(`def out2(x: ${T}, y: ${T}) -> U32:`, "  (out(x) + (out(y) * 10 : U32) : U32)"));
      parts.push(lines(head, `  x = ${make}`, `  y = ${make}`, `  out2(${step("x")}, y)`));
    }
    return { "reuse.bend": ["import Base", "", "# conformance: nat-max 200", "", parts.join("\n\n"), ""].join("\n") };
  },
};

// ---- rebuild: a record taken apart and made again from its own fields ----
// keep takes P apart and makes it again: as it was (the Rebuild Pass, rebuildCl, hands
// back the record itself), or, picked by k, with change=one one field changed, swap its
// first two fields swapped, all every field changed. kind: P is Data or Type; fields: 2
// or 3 U32s. where=plain: run calls keep once; loop: go takes P apart and rebuilds it
// each round; frames: walk does so for each record of a list, the rebuilt one in front of
// its call on the rest (a hole of the Heap Frames Pass). mod=other: everything but run is
// in lib.bend, which main imports.
const rebuild: Template = {
  id: "rebuild",
  about: "a record taken apart and made again from its own fields, some of them changed",
  settings: [
    ["kind", ["data", "type"]],
    ["fields", ["2", "3"]],
    ["change", ["none", "one", "swap", "all"]],
    ["where", ["plain", "loop", "frames"]],
    ["mod", ["same", "other"]],
  ],
  write(s, rnd) {
    const M = 2 + below(rnd, 8);
    const S = below(rnd, 3);
    const three = s.fields === "3";
    const fs = three ? ["a", "b", "c"] : ["a", "b"];
    const other = s.mod === "other";
    const L = other ? "L." : "";
    const Q = s.kind === "type" ? "&1" : "&2";
    const P = (xs: string[]) => `P{${xs.join(", ")}}`;
    const pat = P(fs.map((f) => "+" + f));
    const same = P(fs);
    const changed = {
      none: null,
      one: P(["a", "(b + k : U32)", ...fs.slice(2)]),
      swap: P(["b", "a", ...fs.slice(2)]),
      all: P(["(a + k : U32)", `(b * ${M} : U32)`, ...(three ? ["(c + 1 : U32)"] : [])]),
    }[s.change];
    const made = changed ? `Bool.pick(P, U32.is_eq((k % 3 : U32), ${S}), ${same}, ${changed})` : same;
    const lib: string[] = [];
    lib.push(lines(`type P is ${s.kind === "type" ? "Type" : "Data"}:`, `  P{${fs.map((f) => `${f}: U32`).join(", ")}}`));
    lib.push(lines("def psum(o: P) -> U32:", `  ${pat} = o`, `  ${three ? "((a + (b * 1000 : U32) : U32) + (c * 7 : U32) : U32)" : "(a + (b * 1000 : U32) : U32)"}`));
    const args = fs.map((f) => `+${f}: U32`).join(", ");
    const main: string[] = [];
    switch (s.where) {
      case "plain":
        lib.push(lines("def keep(o: P, +k: U32) -> P:", `  ${pat} = o`, `  ${made}`));
        main.push(lines(`def run(${args}, +k: U32) -> U32:`, `  ${L}psum(${L}keep(${L}${same}, k))`));
        break;
      case "loop":
        lib.push(lines("def go(n: Nat, o: P, +k: U32) -> P:", "  match n:", "    case 0n:", "      o", "    case 1n+p:", `      ${pat} = o`, `      go(p, ${made}, (k + 1 : U32))`));
        main.push(lines(`def run(n: Nat, ${args}, +k: U32) -> U32:`, `  ${L}psum(${L}go(n, ${L}${same}, k))`));
        break;
      case "frames":
        lib.push(
          lines(`def walk(xs: List<${Q}, P>, +k: U32) -> List<${Q}, P>:`, "  match xs:", "    case Nil{}:", "      Nil{}", "    case Con{o, t}:", `      ${pat} = o`, `      Con{${made}, walk(t, (k + 1 : U32))}`),
          lines(`def mkl(xs: List<&2, U32>) -> List<${Q}, P>:`, "  match xs:", "    case []:", "      Nil{}", "    case +x <> t:", `      Con{${P(["x", "(x + 1 : U32)", ...(three ? [`(x * ${M} : U32)`] : [])])}, mkl(t)}`),
          lines(`def outl(xs: List<${Q}, P>) -> List<&2, U32>:`, "  match xs:", "    case Nil{}:", "      []", "    case Con{o, t}:", "      psum(o) <> outl(t)"),
        );
        main.push(lines("def run(xs: List<&2, U32>, +k: U32) -> List<&2, U32>:", `  ${L}outl(${L}walk(${L}mkl(xs), k))`));
        break;
    }
    const file = (imports: string[], defs: string[]) => ["import Base", ...imports, "", "# conformance: nat-max 200", "", defs.join("\n\n"), ""].join("\n");
    const out: Record<string, string> = {};
    if (other) {
      out["lib.bend"] = file([], lib);
      out["rebuild.bend"] = file(["import ./lib.bend as L"], main);
    } else out["rebuild.bend"] = file([], [...lib, ...main]);
    return out;
  },
};

// ---- frames: a self call whose pair result goes into a cons or a constructor ----
// walk(xs, k) calls itself on the rest of xs and hands its result, a pair L & U32 (depth=2:
// L & U32 & U32), to con, which puts a head in front of the L and updates the rest: a
// hole of the Heap Frames Pass (unwindCl) that reads the pair apart. into: L is a list or
// a user type of Node and Leaf. capture: what the hole reads besides the pair: nothing (a
// constant head), x, or x and y = x * M + k computed before the call (x - y: their order
// matters); closure: con returns a closure that reads the pair when run, after the frames
// below it have been unwound, and run applies it.
const frames: Template = {
  id: "frames",
  about: "a self call whose pair result a hole takes apart into a cons or a constructor",
  settings: [
    ["depth", ["1", "2"]],
    ["into", ["list", "ctor"]],
    ["capture", ["none", "one", "two", "closure"]],
  ],
  write(s, rnd) {
    const M = 2 + below(rnd, 8);
    const C = below(rnd, 100);
    const deep = s.depth === "2";
    const list = s.into === "list";
    const L = list ? "List<&2, U32>" : "T";
    const cons = (h: string, t: string) => (list ? `${h} <> ${t}` : `Node{${h}, ${t}}`);
    const NIL = list ? "[]" : "Leaf{}";
    const parts: string[] = [];
    if (!list) parts.push(lines("type T is Data:", "  Leaf{}", "  Node{v: U32, rest: T}"));
    const walkHead = (R: string) => [`def walk(xs: List<&2, U32>, +k: U32) -> ${R}:`, "  match xs:", "    case []:"];
    if (s.capture === "closure") {
      const FR = `(U32 -> ${L}) & U32${deep ? " & U32" : ""}`;
      parts.push(lines(`def app(r: ${FR}, +z: U32) -> ${L}:`, `  (g, n${deep ? ", m" : ""}) = r`, `  ${cons(deep ? "((z + n : U32) + m : U32)" : "(z + n : U32)", "g(z)")}`));
      parts.push(lines(`def con(+x: U32, r: ${FR}) -> ${FR}:`, `  ((y: U32) => app(r, (y + x : U32)), (x + ${C} : U32)${deep ? `, (x * ${M} : U32)` : ""})`));
      parts.push(lines(...walkHead(FR), `      ((z: U32) => ${cons("z", NIL)}, k${deep ? ", 1" : ""})`, "    case +x <> t:", "      con(x, walk(t, (k + 1 : U32)))"));
      parts.push(lines(`def run(xs: List<&2, U32>, +k: U32, +z: U32) -> ${L}:`, "  app(walk(xs, k), z)"));
    } else {
      const R = `${L} & U32${deep ? " & U32" : ""}`;
      const ps = { none: "", one: "+x: U32, ", two: "+x: U32, +y: U32, " }[s.capture]!;
      const head = { none: String(C), one: `(x + ${C} : U32)`, two: "(x - y : U32)" }[s.capture]!;
      const n2 = s.capture === "none" ? "(n + 1 : U32)" : "(n + x : U32)";
      parts.push(lines(`def con(${ps}r: ${R}) -> ${R}:`, `  (t, ${deep ? "+n, m" : "n"}) = r`, `  (${cons(head, "t")}, ${n2}${deep ? ", ((m * 3 : U32) + n : U32)" : ""})`));
      const as = { none: "", one: "x, ", two: "x, y, " }[s.capture]!;
      parts.push(lines(...walkHead(R), `      (${NIL}, k${deep ? ", 1" : ""})`, "    case +x <> t:", s.capture === "two" && `      +y = ((x * ${M} : U32) + k : U32)`, `      con(${as}walk(t, (k + 1 : U32)))`));
    }
    return { "frames.bend": ["import Base", "", parts.join("\n\n"), ""].join("\n") };
  },
};

// ---- cursor: a string walker with reader/suffix helpers, default arms, and slice escapes ----
const cursor: Template = {
  id: "cursor",
  about: "a string walker carrying cursors through reader and suffix helpers, default arms, and escapes",
  settings: [
    ["helper", ["none", "reader", "suffix"]],
    ["arm", ["exact", "default"]],
    ["escape", ["no", "yes"]],
    ["mod", ["same", "other"]],
  ],
  write(s, rnd) {
    const K = 1 + below(rnd, 15);
    const other = s.mod === "other";
    const L = other ? "L." : "";
    const esc = s.escape === "yes";
    const RT = esc ? "String & U32" : "U32";
    const done = esc ? "(s, acc)" : "acc";
    const lib: string[] = [];
    if (s.helper === "reader") {
      lib.push(lines("def head_is(s: String, +c: Char) -> Bool:", "  match s:", "    case SNil{}:", "      False{}", "    case SCon{x, _}:", "      Char.is_eq(x, c)"));
    } else if (s.helper === "suffix") {
      lib.push(lines("def skip_k(n: Nat, s: String) -> String:", "  match n:", "    case 0n:", "      s", "    case 1n+p:", "      match s:", "        case SNil{}:", "          SNil{}", "        case SCon{_, t}:", "          skip_k(p, t)"));
    }
    const stepBody =
      s.helper === "none"
        ? lines("          +add = Bool.pick(U32, Char.is_eq(x, c), 1, 0)", `          walk(p, t, c, ((acc + add : U32) + ${K} : U32))`)
        : s.helper === "reader"
          ? lines(`          +hit = Bool.or(Char.is_eq(x, c), ${L}head_is(t, c))`, "          +add = Bool.pick(U32, hit, 1, 0)", `          walk(p, t, c, ((acc + add : U32) + ${K} : U32))`)
          : lines(`          +rest = ${L}skip_k(1n, t)`, "          +add = Bool.pick(U32, Char.is_eq(x, c), 1, 0)", `          walk(p, rest, c, ((acc + add : U32) + ${K} : U32))`);
    const matchArms = s.arm === "exact" ? lines("        case SNil{}:", `          ${done}`, "        case SCon{x, +t}:", stepBody) : lines("        case SCon{x, +t}:", stepBody, "        case _:", `          ${done}`);
    const main = [lines(`def walk(fuel: Nat, +s: String, +c: Char, +acc: U32) -> ${RT}:`, "  match fuel:", "    case 0n:", `      ${done}`, "    case 1n+p:", "      match s:", matchArms), lines(`def run(+s: String, +c: Char) -> ${RT}:`, "  walk(String.length(s), s, c, 0)")];
    const file = (imports: string[], defs: string[]) => ["import Base", ...imports, "", "# conformance: nat-max 30", "", defs.join("\n\n"), ""].join("\n");
    const out: Record<string, string> = {};
    if (other && lib.length > 0) {
      out["lib.bend"] = file([], lib);
      out["cursor.bend"] = file(["import ./lib.bend as L"], main);
    } else {
      out["cursor.bend"] = file([], [...lib, ...main]);
    }
    return out;
  },
};

// ---- sums: a loop whose state is a multi-constructor sum type, optionally inside a pair ----
const sums: Template = {
  id: "sums",
  about: "a loop carrying a sum state directly or inside a pair, updated inline or by a helper",
  settings: [
    ["ctors", ["2", "3"]],
    ["step", ["inline", "helper"]],
    ["wrap", ["plain", "pair"]],
  ],
  write(s, rnd) {
    const M = 2 + below(rnd, 7);
    const K = 1 + below(rnd, 29);
    const three = s.ctors === "3";
    const pair = s.wrap === "pair";
    const tyDef = three ? lines("type St is Data:", "  SRun{a: U32, b: U32}", "  SSkip{a: U32, s: String}", "  SDone{v: U32}") : lines("type St is Data:", "  SRun{a: U32, b: U32}", "  SDone{v: U32}");
    const finish = three
      ? lines("def finish(st: St) -> U32:", "  match st:", "    case SRun{a, b}:", "      (a + b : U32)", "    case SSkip{a, s}:", "      (a + U32.from_nat(String.length(s)) : U32)", "    case SDone{v}:", "      v")
      : lines("def finish(st: St) -> U32:", "  match st:", "    case SRun{a, b}:", "      (a + b : U32)", "    case SDone{v}:", "      v");
    const runNext = three
      ? `Bool.pick(St, U32.is_eq((i % 3 : U32), 0), SSkip{(a + i : U32), "ok"}, Bool.pick(St, U32.is_eq((i % 5 : U32), 0), SDone{(a + b : U32)}, SRun{((a * ${M} : U32) + ${K} : U32), (b + i : U32)}))`
      : `Bool.pick(St, U32.is_eq((i % 4 : U32), 0), SDone{(a + b : U32)}, SRun{((a * ${M} : U32) + ${K} : U32), (b + i : U32)})`;
    const nextMatch = (pad: string) =>
      three
        ? lines(`${pad}match st:`, `${pad}  case SRun{+a, +b}:`, `${pad}    ${runNext}`, `${pad}  case SSkip{+a, s}:`, `${pad}    SRun{(a + U32.from_nat(String.length(s)) : U32), i}`, `${pad}  case SDone{v}:`, `${pad}    SDone{v}`)
        : lines(`${pad}match st:`, `${pad}  case SRun{+a, +b}:`, `${pad}    ${runNext}`, `${pad}  case SDone{v}:`, `${pad}    SDone{v}`);
    const parts: string[] = [tyDef, finish];
    if (s.step === "helper") parts.push(lines("def next(st: St, +i: U32) -> St:", nextMatch("  ")));
    if (pair) {
      if (s.step === "helper") {
        parts.push(lines("def go(n: Nat, r: St & U32, +i: U32) -> U32:", "  match n:", "    case 0n:", "      (st, +k) = r", "      (finish(st) + k : U32)", "    case 1n+p:", "      (st, +k) = r", "      go(p, (next(st, i), (k + 1 : U32)), (i + 1 : U32))"));
      } else {
        const inlineStep = three
          ? lines(
              "      (st, +k) = r",
              "      match st:",
              "        case SRun{+a, +b}:",
              `          go(p, (${runNext}, (k + 1 : U32)), (i + 1 : U32))`,
              "        case SSkip{+a, s}:",
              "          go(p, (SRun{(a + U32.from_nat(String.length(s)) : U32), i}, (k + 1 : U32)), (i + 1 : U32))",
              "        case SDone{v}:",
              "          go(p, (SDone{v}, (k + 1 : U32)), (i + 1 : U32))",
            )
          : lines("      (st, +k) = r", "      match st:", "        case SRun{+a, +b}:", `          go(p, (${runNext}, (k + 1 : U32)), (i + 1 : U32))`, "        case SDone{v}:", "          go(p, (SDone{v}, (k + 1 : U32)), (i + 1 : U32))");
        parts.push(lines("def go(n: Nat, r: St & U32, +i: U32) -> U32:", "  match n:", "    case 0n:", "      (st, +k) = r", "      (finish(st) + k : U32)", "    case 1n+p:", inlineStep));
      }
      parts.push(lines("def run(n: Nat, a: U32, b: U32) -> U32:", "  go(n, (SRun{a, b}, 0), 0)"));
    } else {
      if (s.step === "helper") {
        parts.push(lines("def go(n: Nat, st: St, +i: U32) -> U32:", "  match n:", "    case 0n:", "      finish(st)", "    case 1n+p:", "      go(p, next(st, i), (i + 1 : U32))"));
      } else {
        const inlineStep = three
          ? lines("      match st:", "        case SRun{+a, +b}:", `          go(p, ${runNext}, (i + 1 : U32))`, "        case SSkip{+a, s}:", "          go(p, SRun{(a + U32.from_nat(String.length(s)) : U32), i}, (i + 1 : U32))", "        case SDone{v}:", "          go(p, SDone{v}, (i + 1 : U32))")
          : lines("      match st:", "        case SRun{+a, +b}:", `          go(p, ${runNext}, (i + 1 : U32))`, "        case SDone{v}:", "          go(p, SDone{v}, (i + 1 : U32))");
        parts.push(lines("def go(n: Nat, st: St, +i: U32) -> U32:", "  match n:", "    case 0n:", "      finish(st)", "    case 1n+p:", inlineStep));
      }
      parts.push(lines("def run(n: Nat, a: U32, b: U32) -> U32:", "  go(n, SRun{a, b}, 0)"));
    }
    return { "sums.bend": ["import Base", "", "# conformance: nat-max 40", "", parts.join("\n\n"), ""].join("\n") };
  },
};

// ---- bounded: non-tail fuel recursion specialized onto the machine stack vs heap frames ----
const bounded: Template = {
  id: "bounded",
  about: "non-tail fuel recursion calling bounded stack twins and frame loops, with U32 or pair results",
  settings: [
    ["branch", ["1", "2"]],
    ["ret", ["u32", "pair"]],
    ["fuel", ["small", "edge"]],
  ],
  write(s, rnd) {
    const M = 2 + below(rnd, 7);
    const K = 1 + below(rnd, 29);
    const two = s.branch === "2";
    const pair = s.ret === "pair";
    const RT = pair ? "U32 & U32" : "U32";
    const parts: string[] = [];
    if (pair) {
      parts.push(
        lines("def combine(r: U32 & U32, +x: U32) -> U32 & U32:", "  (a, b) = r", `  ((a + x : U32), ((b * ${M} : U32) + ${K} : U32))`),
        ...(two ? [lines("def combine2(r1: U32 & U32, r2: U32 & U32) -> U32 & U32:", "  (a1, b1) = r1", "  (a2, b2) = r2", "  ((a1 + a2 : U32), (b1 .^. b2 : U32))")] : []),
        lines(`def go(fuel: Nat, +x: U32) -> ${RT}:`, "  match fuel:", "    case 0n:", `      (x, (x + ${K} : U32))`, "    case 1n+(+p):", two ? "      combine2(go(p, (x + 1 : U32)), go(p, (x + 2 : U32)))" : "      combine(go(p, (x + 1 : U32)), x)"),
      );
    } else {
      parts.push(lines("def go(fuel: Nat, +x: U32) -> U32:", "  match fuel:", "    case 0n:", "      x", "    case 1n+(+p):", two ? `      ((go(p, (x + ${K} : U32)) + go(p, (x .^. ${M} : U32)) : U32) + 1 : U32)` : `      ((go(p, (x + ${K} : U32)) * ${M} : U32) + 1 : U32)`));
    }
    if (s.fuel === "small") {
      parts.push(lines(`def run(+x: U32) -> ${RT}:`, "  go(4n, x)"));
    } else if (two) {
      parts.push(lines(`def run(b: Bool, n: Nat, +x: U32) -> ${RT}:`, "  match b:", "    case True{}:", "      go(6n, x)", "    case False{}:", "      go(n, x)"));
    } else {
      parts.push(lines(`def run(b: Bool, +x: U32) -> ${RT}:`, "  match b:", "    case True{}:", "      go(256n, x)", "    case False{}:", "      go(257n, x)"));
    }
    return { "bounded.bend": ["import Base", "", "# conformance: nat-max 8", "", parts.join("\n\n"), ""].join("\n") };
  },
};

export const TEMPLATES: Template[] = [untaken, pairs, once, mod, build, reuse, rebuild, frames, cursor, sums, bounded];
export const templateOf = (id: string): Template => {
  const t = TEMPLATES.find((t) => t.id === id);
  if (!t) throw new Error(`no template ${id}: one of ${TEMPLATES.map((t) => t.id).join(", ")}`);
  return t;
};

export type Variant = { template: string; settings: Settings; seed: number };
export const nameOf = (v: Variant): string =>
  `${v.template}:${templateOf(v.template)
    .settings.map(([k]) => `${k}=${v.settings[k]}`)
    .join(",")}:${v.seed}`;
export function parseName(name: string): Variant {
  const m = /^([a-z]+):([^:]*):(\d+)$/.exec(name);
  if (!m) throw new Error(`${name}: a variant is <template>:<setting>=<value>,...:<seed>`);
  const t = templateOf(m[1]);
  const settings: Settings = {};
  for (const kv of m[2].split(",").filter(Boolean)) {
    const [k, v] = kv.split("=");
    const def = t.settings.find(([n]) => n === k);
    if (!def) throw new Error(`${name}: ${t.id} has no setting ${k}`);
    if (!def[1].includes(v)) throw new Error(`${name}: ${k} is one of ${def[1].join(", ")}`);
    settings[k] = v;
  }
  for (const [k] of t.settings) if (!(k in settings)) throw new Error(`${name}: setting ${k} missing`);
  return { template: t.id, settings, seed: Number(m[3]) };
}
// A random variant of t: each setting drawn uniformly, and a seed.
export function randomVariant(t: Template, rnd: () => number): Variant {
  const settings: Settings = {};
  for (const [k, vs] of t.settings) settings[k] = vs[below(rnd, vs.length)];
  return { template: t.id, settings, seed: 1 + below(rnd, 99999) };
}
// The files of a variant, each with a header naming it; the main file is files[main].
export function generate(v: Variant): { main: string; files: Record<string, string> } {
  const t = templateOf(v.template);
  const name = nameOf(v);
  const body = t.write(v.settings, rng(v.seed));
  const head = `# variant ${name}\n# written by test/templates.ts (bun test/variants.ts --write ${name} <dir>)\n`;
  const files: Record<string, string> = {};
  for (const [p, text] of Object.entries(body)) files[p] = head + text;
  return { main: `${t.id}.bend`, files };
}
