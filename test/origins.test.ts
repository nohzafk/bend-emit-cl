import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BASE_BEND } from "../vendor/bend/bend2/bend.ts";
import { emitCl, type Origin } from "../src/emit-cl.ts";

// Each emitted function's origin: the `;; bend:` line before its defun and its entry in
// <stem>.map.json, for every fixture.

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, "test/fixtures");
// a conformance run's bend driver (_conform_*.bend) is no fixture: test.sh runs those beside these tests
const NAMES = fs.readdirSync(FIXTURES).filter((f) => f.endsWith(".bend") && !f.startsWith("_conform")).map((f) => f.slice(0, -5)).sort();
const ARENA = new Set(["arena"]);

type Emitted = { lisp: string; off: string; map: { package: string; functions: Record<string, Origin> } };
const got: Record<string, Emitted> = {};
let tmp = "";

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-origins-"));
  for (const name of NAMES) {
    const core = path.join(FIXTURES, `${name}.bend`);
    const on = path.join(tmp, "on");
    const off = path.join(tmp, "off");
    const a = await emitCl(core, on, undefined, { arena: ARENA.has(name) });
    const b = await emitCl(core, off, undefined, { arena: ARENA.has(name), origins: false });
    got[name] = {
      lisp: fs.readFileSync(a.lispPath, "utf8"),
      off: fs.readFileSync(b.lispPath, "utf8"),
      map: JSON.parse(fs.readFileSync(a.lispPath.replace(/\.lisp$/, ".map.json"), "utf8")),
    };
    expect(fs.existsSync(b.lispPath.replace(/\.lisp$/, ".map.json")), `${name}: a map with origins off`).toBe(false);
  }
}, 600_000);

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const ORIGIN_LINE = /^;; bend: (\S+) (\S+):(\d+)(?:, (.+))?$/;

test("origins: without its origin lines, each fixture's Lisp is the Lisp emitted with origins off", () => {
  for (const name of NAMES) {
    const { lisp, off } = got[name];
    expect(lisp.replace(/^;; bend: [^\n]*\n/gm, ""), name).toBe(off);
    expect(lisp, name).not.toBe(off);
  }
});

test("origins: every defun past the runtime has an origin line and a map entry, and nothing else has either", () => {
  for (const name of NAMES) {
    const { lisp, map } = got[name];
    const cut = lisp.indexOf("; ---- Compiled Definitions ----");
    expect(cut, name).toBeGreaterThan(0);
    expect(lisp.slice(0, cut), `${name}: runtime and data`).not.toContain(";; bend:");
    const lines = lisp.slice(cut).split("\n");
    const seen = new Map<string, Origin>();
    lines.forEach((l, i) => {
      if (l.startsWith("(defun ")) {
        const sym = l.split(" ")[1];
        const m = ORIGIN_LINE.exec(lines[i - 1]);
        expect(m, `${name}: ${sym} has no origin line`).not.toBeNull();
        seen.set(sym.toUpperCase(), { def: m![1], file: m![2], line: Number(m![3]), variant: m![4] ?? null });
      } else if (l.startsWith(";; bend:")) {
        expect(lines[i + 1], `${name}: origin line not before a defun`).toStartWith("(defun ");
      }
    });
    expect(seen.size, name).toBeGreaterThan(0);
    expect(map.package, name).toBe(`bend.${name}`);
    expect(map.functions, name).toEqual(Object.fromEntries(seen));
  }
});

test("origins: each entry's line is the header of its def in its file", () => {
  const texts = new Map<string, string[]>();
  for (const name of NAMES) {
    for (const [sym, o] of Object.entries(got[name].map.functions)) {
      const file = path.isAbsolute(o.file) ? o.file : path.join(FIXTURES, o.file);
      if (!texts.has(file)) texts.set(file, fs.readFileSync(file, "utf8").split("\n"));
      const line = texts.get(file)![o.line - 1] ?? "";
      expect(line, `${name} ${sym}`).toMatch(new RegExp(`^\\s*(?:@unsafe\\s+)?def\\s+${o.def.replace(/\./g, "\\.")}(?![\\w.])`));
    }
  }
});

test("origins: the def, file, line and variant of a function of each kind", () => {
  const at = (name: string, sym: string) => got[name].map.functions[sym];
  const src = (file: string, line: number) => fs.readFileSync(file, "utf8").split("\n")[line - 1];
  // as written, pairs split and returned in two values, nested
  expect(at("nested_pairs", "$SCAN_GO")).toEqual({ def: "scan.go", file: "nested_pairs.bend", line: 23, variant: null });
  expect(at("nested_pairs", "$SCAN_GO$S1S$MVS")).toEqual({ def: "scan.go", file: "nested_pairs.bend", line: 23, variant: "pair parameters split, pair result in two values" });
  expect(src(path.join(FIXTURES, "nested_pairs.bend"), 23)).toStartWith("def scan.go(");
  expect(at("nested_pairs", "$SORT3$MVS")).toEqual({ def: "sort3", file: "nested_pairs.bend", line: 52, variant: "pair result in two values" });
  expect(at("nested_pairs", "$CLS$S0")).toEqual({ def: "cls", file: "nested_pairs.bend", line: 19, variant: "pair parameters split" });
  // fills in a given record
  expect(at("reuse", "$C_STORE$R")).toEqual({ def: "c.store", file: "reuse.bend", line: 12, variant: "fills in a given record" });
  expect(src(path.join(FIXTURES, "reuse.bend"), 12)).toStartWith("def c.store(");
  // a string slice read in place
  expect(at("build", "$STARTS$PEEL")).toEqual({ def: "starts", file: "build.bend", line: 62, variant: "string slice read in place" });
  expect(src(path.join(FIXTURES, "build.bend"), 62)).toStartWith("def starts(");
  // the public entries
  expect(at("module_user", "CHAIN-SUM")).toEqual({ def: "chain_sum", file: "module_user.bend", line: 4, variant: "public entry" });
  expect(at("module_user", "CHAIN_SUM")).toEqual({ def: "chain_sum", file: "module_user.bend", line: 4, variant: "public entry" });
  // an imported module's def, under its own name
  expect(at("module_user", "$SYMBOLS_STEP")).toEqual({ def: "step", file: "symbols.bend", line: 22, variant: null });
  expect(src(path.join(FIXTURES, "symbols.bend"), 22)).toStartWith("def step(");
  // Base, by its absolute path
  const not = at("higher_order", "$BOOL_NOT");
  expect(not).toEqual({ def: "Bool.not", file: BASE_BEND, line: not.line, variant: null });
  expect(src(BASE_BEND, not.line)).toStartWith("def Bool.not(");
});
