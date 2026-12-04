import { defs, requireDef } from "./def-text.ts";
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BASE_BEND } from "../vendor/bend/bend2/bend.ts";
import { emitCl, type Origin } from "../src/emit-cl.ts";

// Match each emitted definition to its source map entry.

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, "test/fixtures");
// a conformance run's bend driver (_conform_*.bend) is no fixture: test.sh runs those beside these tests
const NAMES = fs
  .readdirSync(FIXTURES)
  .filter((f) => f.endsWith(".bend") && !f.startsWith("_conform"))
  .map((f) => f.slice(0, -5))
  .sort();
const ARENA = new Set(["arena"]);

type Emitted = { lisp: string; map: { package: string; functions: Record<string, Origin> } };
const got: Record<string, Emitted> = {};
let tmp = "";

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-origins-"));
  for (const name of NAMES) {
    const core = path.join(FIXTURES, `${name}.bend`);
    const on = path.join(tmp, "on");
    const a = await emitCl(core, on, undefined, { arena: ARENA.has(name) });
    got[name] = {
      lisp: fs.readFileSync(a.lispPath, "utf8"),
      map: JSON.parse(fs.readFileSync(a.lispPath.replace(/\.lisp$/, ".map.json"), "utf8")),
    };
  }
}, 600_000);

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

test("origins: each compiled def has header metadata and a matching source map entry", () => {
  for (const name of NAMES) {
    const { lisp, map } = got[name];
    const cut = lisp.indexOf("; ---- Compiled Definitions ----");
    expect(cut, name).toBeGreaterThan(0);
    expect(lisp, name).not.toContain(";; bend:");
    expect(
      defs(lisp.slice(0, cut)).every((d) => d.options.length === 0),
      name,
    ).toBe(true);
    const compiled = defs(lisp.slice(cut));
    expect(compiled.length, name).toBeGreaterThan(0);
    expect(map.package, name).toBe(`bend.${name}`);
    expect(
      compiled.map((d) => d.name.toUpperCase()),
      name,
    ).toEqual(Object.keys(map.functions));
    for (const { name: sym, options } of compiled) {
      const { def, file, line, variant } = map.functions[sym.toUpperCase()]!;
      expect(file, sym).toBe(name);
      const from = [":from", JSON.stringify(def), JSON.stringify(file + ":" + line)];
      const twin = options.find((op) => Array.isArray(op) && op[0] === ":twin");
      const entry = variant === "public entry";
      if (variant && !entry && variant !== "template instance") {
        expect(twin, sym).toEqual([":twin", expect.stringMatching(/^\$/), JSON.stringify(variant)]);
      } else {
        expect(twin, sym).toBeUndefined();
      }
      const expected = [...(entry ? [":entry"] : []), from, ...(twin ? [twin] : [])];
      expect(options.slice(-expected.length), sym).toEqual(expected);
      expect(
        options.slice(0, -expected.length).every((x) => typeof x === "string" && [":inline", ":kept", ":shared-slots"].includes(x)),
        sym,
      ).toBe(true);
    }
  }
});

test("origins: a source def and an entry use the single-file input stem", () => {
  expect(requireDef(got.basic.lisp, "$apply_op").options).toEqual([":inline", [":from", '"apply_op"', '"basic:8"']]);
  expect(requireDef(got.basic.lisp, "apply-op").options).toEqual([":entry", [":from", '"apply_op"', '"basic:8"']]);
});

test("origins: pass-made twins name their direct parent", () => {
  const cases = [
    ["boundary", "$in_field_second$s0", "$in_field_second"],
    ["boundary", "$in_round_of_fields_go$s1", "$in_round_of_fields_go"],
    ["boundary", "$in_order_big$mv", "$in_order_big"],
    ["bounded", "$tree_grow$st", "$tree_grow"],
    ["bounded", "$pair_bump$s0$mv", "$pair_bump"],
    ["bounded", "$pair_go$mv$st", "$pair_go$mv"],
    ["bounded", "$sum_fuel_helper$tp1", "$sum_fuel_helper"],
    ["bounded", "$sum_fuel_helper$tp1$st", "$sum_fuel_helper$tp1"],
    ["cells_dep", "$bad_cur$cur1", "$bad_cur"],
    ["cursor", "$skip_n$cur1$suf1", "$skip_n"],
    ["lazy", "$rec_read_boom$s0$mv", "$rec_read_boom"],
    ["records", "$acc_go$s2$mvs", "$acc_go"],
    ["records", "$acc_out$s0s", "$acc_out"],
    ["reuse", "$c_store$r", "$c_store"],
    ["sums", "$c_next$mv$tr1", "$c_next$mv"],
    ["sums", "$c_fin$s0$tp1", "$c_fin$s0"],
  ];
  for (const [fixture, name, parent] of cases) {
    const twin = requireDef(got[fixture].lisp, name).options.at(-1);
    expect(Array.isArray(twin) && twin[1], name).toBe(parent);
  }
});

test("origins: each entry names the line of a def in Base, the fixture, or its import", () => {
  const imported: Record<string, string> = { carried_user: "carried.bend", module_user: "symbols.bend", rebuild: "rebuild_type.bend", "tables-user": "tables.bend" };
  const texts = new Map<string, string[]>();
  for (const name of NAMES) {
    const files = [BASE_BEND, path.join(FIXTURES, name + ".bend")];
    if (imported[name]) files.push(path.join(FIXTURES, imported[name]));
    for (const file of files) if (!texts.has(file)) texts.set(file, fs.readFileSync(file, "utf8").split("\n"));
    for (const [sym, o] of Object.entries(got[name].map.functions)) {
      const header = new RegExp(`^\\s*(?:@unsafe\\s+)?def\\s+${o.def.replace(/\./g, "\\.")}(?![\\w.])`);
      expect(
        files.some((file) => header.test(texts.get(file)![o.line - 1] ?? "")),
        `${name} ${sym}`,
      ).toBe(true);
    }
  }
});

test("origins: the def, file, line and variant of a function of each kind", () => {
  const at = (name: string, sym: string) => got[name].map.functions[sym];
  const src = (file: string, line: number) => fs.readFileSync(file, "utf8").split("\n")[line - 1];
  // as written, pairs split and returned in two values, nested
  expect(at("nested_pairs", "$SCAN_GO")).toEqual({ def: "scan.go", file: "nested_pairs", line: 23, variant: null });
  expect(at("nested_pairs", "$SCAN_GO$S1S$MVS")).toEqual({ def: "scan.go", file: "nested_pairs", line: 23, variant: "pair parameters split, pair result in two values" });
  expect(src(path.join(FIXTURES, "nested_pairs.bend"), 23)).toStartWith("def scan.go(");
  expect(at("nested_pairs", "$SORT3$MVS")).toEqual({ def: "sort3", file: "nested_pairs", line: 52, variant: "pair result in two values" });
  expect(at("nested_pairs", "$SCAN_GO$S1S")).toEqual({ def: "scan.go", file: "nested_pairs", line: 23, variant: "pair parameters split" });
  expect(at("records", "$W_XOR$S0_1$MV")).toEqual({ def: "w.xor", file: "records", line: 11, variant: "record parameters split, record result in values" });
  expect(at("records", "$ACC_GO$S2$MVS")).toEqual({ def: "acc.go", file: "records", line: 66, variant: "record parameters split, pair and record result in values" });
  expect(at("records", "$ACC_OUT$S0S")).toEqual({ def: "acc.out", file: "records", line: 73, variant: "pair and record parameters split" });
  // fills in a given record
  expect(at("reuse", "$C_STORE$R")).toEqual({ def: "c.store", file: "reuse", line: 12, variant: "fills in a given record" });
  expect(src(path.join(FIXTURES, "reuse.bend"), 12)).toStartWith("def c.store(");
  // Reader and suffix twins retain their source origins and distinguish their signatures.
  expect(at("cursor", "$LEAD$CUR0")).toEqual({ def: "lead", file: "cursor", line: 40, variant: "string taken as a cursor" });
  expect(src(path.join(FIXTURES, "cursor.bend"), 40)).toStartWith("def lead(");
  expect(at("cursor", "$SKIP_N$CUR1$SUF1")).toEqual({ def: "skip_n", file: "cursor", line: 77, variant: "string taken as a cursor, gives the rest of its string as an index" });
  expect(src(path.join(FIXTURES, "cursor.bend"), 77)).toStartWith("def skip_n(");
  // the public entries
  expect(at("module_user", "CHAIN-SUM")).toEqual({ def: "chain_sum", file: "module_user", line: 4, variant: "public entry" });
  expect(at("module_user", "CHAIN_SUM")).toEqual({ def: "chain_sum", file: "module_user", line: 4, variant: "public entry" });
  // an imported module's def, under its own name
  expect(at("module_user", "$SYMBOLS_STEP")).toEqual({ def: "step", file: "module_user", line: 22, variant: null });
  expect(src(path.join(FIXTURES, "symbols.bend"), 22)).toStartWith("def step(");
  // Base, by the single-file input stem
  const not = at("higher_order", "$BOOL_NOT");
  expect(not).toEqual({ def: "Bool.not", file: "higher_order", line: not.line, variant: null });
  expect(src(BASE_BEND, not.line)).toStartWith("def Bool.not(");
});
