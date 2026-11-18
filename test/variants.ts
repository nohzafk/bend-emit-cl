#!/usr/bin/env bun
// variants: generated programs (test/templates.ts) through the conformance harness.
//
//   bun test/variants.ts [--seed S] [--count N] [--template id,...] [--jobs J] [--cases C] [--modes all|every-pair|none|<mode>,...] [--keep]
//   bun test/variants.ts --fixed [...]              the fixed set test.sh runs
//   bun test/variants.ts --variant <name>... [...]  the named variants
//   bun test/variants.ts --write <name> <dir>       write a variant's files and stop
//
// Without --fixed or --variant: N random variants of each template (default every
// template, N 25), drawn from seed S (default: a random one); the first line names the seed.
//
// Each variant is written to a directory of its own under .variants/ (gitignored), checked
// by bend (`bend <main> --check-only`; a program bend rejects is a GENERATOR FAULT, a
// failure), and run by test/conformance.ts with --modes (default all), --cases C (default
// 10) and --seed <the variant's seed>. A variant of more than one file (the module template,
// rebuild with mod=other) is also emitted one package per module (--iface, as
// harness/gen/emit-all.ts does) and run with --modules.
//
// A variant that fails is shrunk by its settings: each setting in turn is moved one step
// toward its smallest value, and the change is kept when the variant still fails the same
// way (the same first failure: kind, mode and function, from the same run), until no single
// step still fails. The last variant is run again with records on: the harness shrinks its
// input and writes test/repros/<record>/record.json, whose "variant" holds the template,
// the settings, the seed, and the variant the shrinking started from.
//
// A passing variant prints `ok <name>` and its summary lines; a failing one its reports
// and records. The last line counts them. Exit 1 if any variant failed.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TEMPLATES, generate, nameOf, parseName, randomVariant, rng, templateOf, type Variant } from "./templates.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const BEND = (() => {
  if (process.env.BEND) return process.env.BEND;
  const ver = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
  const toolchain = path.join(os.homedir(), `projects/.toolchains/bend-${ver}/bin/bend`);
  if (fs.existsSync(toolchain)) return toolchain;
  const onPath = Bun.which("bend");
  if (onPath) return onPath;
  throw new Error(`bend not found (set BEND or install bend ${ver})`);
})();
const SBCL = (() => {
  if (process.env.SBCL) return process.env.SBCL;
  const r = Bun.spawnSync(["sh", path.join(ROOT, "tools", "check-sbcl.sh")], { stderr: "inherit" });
  if (r.exitCode !== 0) process.exit(1);
  return r.stdout.toString().trim();
})();

// The fixed set test.sh runs: a few variants of each template, their settings spread out.
export const FIXED = [
  "untaken:form=pick,slow=second,cond=computed,work=spin,inarg=yes:1",
  "untaken:form=match-list,slow=first,cond=param,work=deep,inarg=no:2",
  "untaken:form=match-maybe,slow=second,cond=computed,work=overflow,inarg=yes:3",
  "pairs:depth=2,elem=mixed,shape=left,carrier=loop:1",
  "pairs:depth=1,elem=pair,shape=right,carrier=fnvalue:2",
  "pairs:depth=3,elem=string,shape=right,carrier=loop-lambda:3",
  "once:kind=rec,branches=4,rot=0,payload=list,loop=yes:1",
  "once:kind=pair,branches=3,rot=1,payload=string,loop=no:2",
  "once:kind=array,branches=4,rot=2,payload=u32,loop=yes:3",
  "module:cross=record,hops=2,dir=sub:1",
  "module:cross=unused,hops=2,dir=same:2",
  "module:cross=fnvalue,hops=1,dir=sub:3",
  "module:cross=pair,hops=1,dir=same:4",
  "build:start=short,chars=ascii,reads=once,accs=1,form=loop,wrap=no:1",
  "build:start=slice,chars=four,reads=twice,accs=2,form=fwd,wrap=pair:2",
  "build:start=empty,chars=two,reads=twice,accs=2,form=loop,wrap=pair:3",
  "reuse:kind=rec,ctor=other,field=array,bind=two,init=literal,carry=loop,maker=twin:1",
  "reuse:kind=array,ctor=same,field=u32,bind=two,init=call,carry=direct,maker=make:2",
  "rebuild:kind=type,fields=3,change=one,where=loop,mod=same:1",
  "rebuild:kind=data,fields=3,change=swap,where=loop,mod=other:2",
  "rebuild:kind=type,fields=2,change=one,where=frames,mod=other:3",
  "frames:depth=2,into=ctor,capture=none:1",
  "frames:depth=1,into=list,capture=two:2",
  "frames:depth=2,into=list,capture=closure:3",
];

// ---- arguments ----
const argv = process.argv.slice(2);
let SEED: number | null = null;
let COUNT = 25;
let ONLY: string[] = [];
let JOBS = Math.max(1, Math.min(6, Math.floor(os.cpus().length / 2)));
let CASES = 10;
let MODES = "all";
let KEEP = false;
let FIXED_SET = false;
const NAMED: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--seed") SEED = Number(argv[++i]);
  else if (a === "--count") COUNT = Number(argv[++i]);
  else if (a === "--template") ONLY = argv[++i].split(",");
  else if (a === "--jobs") JOBS = Number(argv[++i]);
  else if (a === "--cases") CASES = Number(argv[++i]);
  else if (a === "--modes") MODES = argv[++i];
  else if (a === "--keep") KEEP = true;
  else if (a === "--fixed") FIXED_SET = true;
  else if (a === "--variant") NAMED.push(argv[++i]);
  else if (a === "--write") {
    const g = generate(parseName(argv[++i]));
    const dir = path.resolve(argv[++i]);
    for (const [p, text] of Object.entries(g.files)) {
      fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
      fs.writeFileSync(path.join(dir, p), text);
    }
    console.log(path.join(dir, g.main));
    process.exit(0);
  } else {
    console.error(`unknown argument ${a}\nusage: bun test/variants.ts [--seed S] [--count N] [--template id,...] [--jobs J] [--cases C] [--modes all|every-pair|none|<mode>,...] [--keep] [--fixed] [--variant <name>]... | --write <name> <dir>`);
    process.exit(2);
  }
}
for (const t of ONLY) templateOf(t);

let variants: Variant[];
if (FIXED_SET || NAMED.length) {
  variants = [...(FIXED_SET ? FIXED : []), ...NAMED].map(parseName);
  console.log(`variants: ${FIXED_SET ? "the fixed set" : "named"}, ${variants.length} variants`);
} else {
  if (SEED === null) SEED = 1 + Math.floor(Math.random() * 999999);
  console.log(`variants: seed ${SEED}`);
  const rnd = rng(SEED);
  variants = [];
  for (const t of TEMPLATES) if (!ONLY.length || ONLY.includes(t.id)) for (let i = 0; i < COUNT; i++) variants.push(randomVariant(t, rnd));
}

// ---- running one variant ----
const WORK = path.join(ROOT, ".variants");
fs.mkdirSync(WORK, { recursive: true });
const RUN = fs.realpathSync(fs.mkdtempSync(path.join(WORK, "run-")));
let dirs = 0;

async function exec(cmd: string[], cwd: string, timeout = 900_000): Promise<{ out: string; code: number }> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", timeout, env: { ...process.env, SBCL, BEND, BEND_NO_TELEMETRY: "1" } });
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  return { out: o + e + (p.signalCode ? `\n<killed: ${p.signalCode}>` : ""), code };
}

// runtime and Base, emitted and compiled once for every --modules run
let baseReady: Promise<string> | null = null;
const EMIT = path.join(ROOT, "src", "emit-cl.ts");
const SHARED = ["--runtime-package", "bend.runtime", "--base-package", "bend.base"];
function base(): Promise<string> {
  baseReady ??= (async () => {
    const dir = path.join(RUN, "base");
    const iface = path.join(dir, ".iface");
    fs.mkdirSync(iface, { recursive: true });
    for (const args of [["--runtime-package", "bend.runtime", "--runtime", dir], [...SHARED, "--iface", iface, "--base", dir]]) {
      const r = await exec(["bun", EMIT, ...args], ROOT);
      if (r.code !== 0) throw new Error(`emit-cl.ts ${args.join(" ")}: ${r.out}`);
    }
    const build = path.join(dir, "build.lisp");
    fs.writeFileSync(
      build,
      `(setf *compile-verbose* nil *compile-print* nil)
(handler-bind ((warning #'muffle-warning))
  (dolist (id '("runtime" "base")) (load (compile-file (format nil "${dir}/~a.lisp" id)))))
`,
    );
    const r = await exec([SBCL, "--script", build], dir);
    if (r.code !== 0) throw new Error(`runtime and base do not compile: ${r.out.slice(0, 500)}`);
    return dir;
  })();
  return baseReady;
}

// The variant's modules emitted one package each into <dir>/.modules, as conformance's
// --modules reads them: ORDER, then <id>.lisp per module, a module after those it imports.
async function emitModules(dir: string, main: string): Promise<{ modules: string } | { error: string }> {
  const b = await base();
  const out = path.join(dir, ".modules");
  const iface = path.join(out, ".iface");
  fs.mkdirSync(iface, { recursive: true });
  for (const f of ["runtime.lisp", "base.lisp", "runtime.fasl", "base.fasl"]) fs.copyFileSync(path.join(b, f), path.join(out, f));
  for (const f of fs.readdirSync(path.join(b, ".iface"))) fs.copyFileSync(path.join(b, ".iface", f), path.join(iface, f));
  const order: string[] = [];
  const visit = (file: string) => {
    const id = path.relative(dir, file).replace(/\.bend$/, "");
    if (order.includes(id)) return;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = /^import\s+(\.{1,2}\/\S+\.bend)/.exec(line.trim());
      if (m) visit(path.resolve(path.dirname(file), m[1]));
    }
    order.push(id);
  };
  visit(path.join(dir, main));
  for (const id of order) {
    const to = path.join(out, `${id}.lisp`);
    const r = await exec(["bun", EMIT, path.join(dir, `${id}.bend`), path.dirname(to), "--package", `bend.${id.replaceAll("/", ".")}`, ...SHARED, "--iface", iface], ROOT);
    if (r.code !== 0) return { error: `emitting ${id} one package per module failed: ${r.out.trim().split("\n").slice(-3).join(" / ")}` };
  }
  fs.writeFileSync(path.join(out, "ORDER"), ["runtime", "base", ...order].join("\n") + "\n");
  return { modules: out };
}

// The failures a conformance run names: "<kind> [<mode>] <function>" as its records are
// labelled, and its other failures as a word; each prefixed with the run ("modules ").
function labelsOf(out: string, code: number, run: string): string[] {
  const ls: string[] = [];
  for (const line of out.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = /^RECORD (.+): \S+$/.exec(line)) || (m = /^NOT RECORDED (.+)$/.exec(line)) || (m = /^NO RECORD for (.+): /.exec(line))) ls.push(m[1]);
    else if ((m = /^HARNESS FAULT: bend rejected the driver for (\S+):/.exec(line))) ls.push(`harness-fault ${m[1]}`);
    else if ((m = /^MODE (\S+): (EMIT FAILED|the public names differ)/.exec(line))) ls.push(`emit-fail ${m[1]}`);
    else if (/^NATIVE BUILD FAILED/.test(line)) ls.push("native-build");
    else if (/^NOTHING COMPARED/.test(line)) ls.push("nothing-compared");
  }
  if (/<killed: /.test(out)) ls.push("timeout");
  if (code !== 0 && ls.length === 0) ls.push(`exit-${code}`);
  return [...new Set(ls)].map((l) => run + l);
}

type Run = { what: string; out: string; code: number; labels: string[] };
type Result = { v: Variant; dir: string; fault: string | null; runs: Run[]; labels: string[] };

async function runVariant(v: Variant, record: unknown = null): Promise<Result> {
  const dir = path.join(RUN, `${++dirs}-${v.template}`);
  const g = generate(v);
  for (const [p, text] of Object.entries(g.files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
  const main = path.join(dir, g.main);
  const res: Result = { v, dir, fault: null, runs: [], labels: [] };
  const chk = await exec([BEND, g.main, "--check-only"], dir, 120_000);
  if (chk.code !== 0 || !/ALL PROOFS CHECK/.test(chk.out)) {
    res.fault = chk.out.trim();
    res.labels = ["generator-fault"];
    return res;
  }
  const how = record ? ["--variant", JSON.stringify(record)] : ["--no-record"];
  const common = [path.join(ROOT, "test", "conformance.ts"), main, "--cases", String(CASES), "--seed", String(v.seed), ...how];
  const modes = MODES === "none" ? [] : ["--modes", MODES];
  const r = await exec(["bun", ...common, ...modes], ROOT);
  res.runs.push({ what: "", out: r.out, code: r.code, labels: labelsOf(r.out, r.code, "") });
  if (Object.keys(g.files).length > 1) {
    const em = await emitModules(dir, g.main);
    if ("error" in em) res.runs.push({ what: "modules", out: em.error, code: 1, labels: ["modules emit-fail"] });
    else {
      const m = await exec(["bun", ...common, "--modules", em.modules], ROOT);
      res.runs.push({ what: "modules", out: m.out, code: m.code, labels: labelsOf(m.out, m.code, "modules ") });
    }
  }
  res.labels = res.runs.flatMap((x) => x.labels);
  return res;
}

const summaries = (r: Result) => r.runs.flatMap((x) => x.out.split("\n").filter((l) => l.startsWith("summary ")));
const report = (r: Result, pad = "") =>
  r.fault
    ? `${pad}GENERATOR FAULT ${nameOf(r.v)}: bend rejects the program (${r.dir})\n${r.fault.split("\n").slice(0, 30).map((l) => pad + "  " + l).join("\n")}`
    : r.runs
        .map((x) => [`${pad}-- ${x.what ? "with --modules" : `--modes ${MODES}`}`, ...x.out.trimEnd().split("\n").filter((l) => !l.startsWith("  skip ")).map((l) => pad + l)].join("\n"))
        .join("\n");
const clean = (r: Result) => KEEP || fs.rmSync(r.dir, { recursive: true, force: true });

// ---- the run ----
const t0 = performance.now();
type Outcome = { name: string; ok: boolean; fault: boolean; secs: number; shrunk?: string; primary?: string; records: string[]; kept?: string };
const outcomes: Outcome[] = [];
let next = 0;
// each variant's lines are printed whole, in the order of the variants, whatever order
// the workers finish them in: the output is the same for any number of jobs
const held = new Map<number, string>();
let printed = 0;
function say(i: number, text: string) {
  held.set(i, text);
  for (; held.has(printed); printed++) {
    console.log(held.get(printed));
    held.delete(printed);
  }
}
async function worker() {
  while (next < variants.length) {
    const i = next++;
    const v = variants[i];
    const name = nameOf(v);
    const s0 = performance.now();
    const r = await runVariant(v);
    const lines: string[] = [];
    const secs = () => Math.round((performance.now() - s0) / 100) / 10;
    if (!r.labels.length) {
      lines.push(`ok ${name} (${secs()} s)`, ...summaries(r));
      clean(r);
      outcomes.push({ name, ok: true, fault: false, secs: secs(), records: [] });
      say(i, lines.join("\n"));
      continue;
    }
    // the reports of the run that failed, with their summary lines, which test.sh counts
    lines.push(`FAILED ${name}: ${r.labels.join("; ")}`, report(r));
    clean(r);
    if (r.fault) {
      outcomes.push({ name, ok: false, fault: true, secs: secs(), records: [] });
      say(i, lines.join("\n"));
      continue;
    }
    // shrinking by settings: one setting one step smaller at a time, while it fails the same way
    const primary = r.labels[0];
    const t = templateOf(v.template);
    let cur = v;
    let steps = 0;
    let tries = 0;
    for (let changed = true; changed; ) {
      changed = false;
      for (const [k, vs] of t.settings) {
        const at = vs.indexOf(cur.settings[k]);
        if (at <= 0) continue;
        const cand: Variant = { ...cur, settings: { ...cur.settings, [k]: vs[at - 1] } };
        const c = await runVariant(cand);
        tries++;
        clean(c);
        if (c.fault) lines.push(report(c, "  "));
        if (c.labels.includes(primary)) {
          lines.push(`  still fails: ${nameOf(cand)}`);
          cur = cand;
          steps++;
          changed = true;
        }
      }
    }
    const shrunk = nameOf(cur);
    lines.push(`  settings shrunk in ${steps} steps (${tries} variants tried): ${shrunk}`);
    // the last one again, recorded: its input shrunk, its template and settings in the record
    const fin = await runVariant(cur, { template: cur.template, settings: cur.settings, seed: cur.seed, name: shrunk, from: name, failure: primary });
    lines.push(report(fin, "  "));
    const records = fin.runs.flatMap((x) => [...x.out.matchAll(/^RECORD .+: (\S+)$/gm)].map((m) => m[1]));
    // a --modules record names the files it was run on: they are kept
    const kept = fin.runs.some((x) => x.what === "modules" && x.labels.length) ? fin.dir : undefined;
    if (!kept) clean(fin);
    else lines.push(`  kept for its --modules records: ${fin.dir}`);
    outcomes.push({ name, ok: false, fault: false, secs: secs(), shrunk, primary, records, kept });
    say(i, lines.join("\n"));
  }
}
try {
  await Promise.all(Array.from({ length: Math.max(1, JOBS) }, worker));
} finally {
  // a worker that threw leaves a gap: what finished after it is printed still
  for (const k of [...held.keys()].sort((a, b) => a - b)) console.log(held.get(k));
  if (!KEEP && !outcomes.some((o) => o.kept)) fs.rmSync(RUN, { recursive: true, force: true });
  else {
    // only the kept variants stay
    const keep = new Set(outcomes.map((o) => o.kept).filter(Boolean));
    if (!KEEP) for (const e of fs.readdirSync(RUN)) if (!keep.has(path.join(RUN, e))) fs.rmSync(path.join(RUN, e), { recursive: true, force: true });
  }
}

const bad = outcomes.filter((o) => !o.ok);
const faults = bad.filter((o) => o.fault).length;
const secs = Math.round((performance.now() - t0) / 1000);
for (const o of bad)
  console.log(
    o.fault
      ? `GENERATOR FAULT ${o.name}`
      : `VARIANT FAILED ${o.name}: ${o.primary}; shrunk to ${o.shrunk}${o.records.length ? `; records: ${o.records.join(", ")}` : ""}`,
  );
console.log(
  `variants: ${outcomes.length} run, ${outcomes.length - bad.length} passed, ${bad.length - faults} failed, ${faults} generator faults; ${SEED !== null ? `seed ${SEED}; ` : ""}${JOBS} jobs, ${CASES} cases, modes ${MODES}; ${secs} s`,
);
process.exit(bad.length ? 1 : 0);
