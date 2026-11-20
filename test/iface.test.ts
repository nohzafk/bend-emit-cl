import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const cli = path.resolve(import.meta.dir, "../src/emit-cl.ts");
const base = path.resolve(import.meta.dir, "../vendor/bend/bend2/base.bend");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
let dir: string;
let out: string;
let ifaces: string;

const source = (m: string) => path.join(dir, m + ".bend");
const file = (m: string) => path.join(ifaces, `bend.${m}.iface.json`);
const read = (m: string) => JSON.parse(fs.readFileSync(file(m), "utf8"));
const write = (m: string, data: unknown) => fs.writeFileSync(file(m), JSON.stringify(data));

function emit(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, cli, ...args]);
  return { code: r.exitCode, err: r.stderr.toString() };
}

function shared(runtime: string) {
  return ["--runtime-package", runtime, "--base-package", "bend.base", "--iface", ifaces];
}

function module(m: string, runtime = "bend.runtime", ...flags: string[]) {
  return emit(source(m), out, "--package", `bend.${m}`, ...shared(runtime), ...flags);
}

function accepts(r: ReturnType<typeof emit>) {
  expect(r.code, r.err).toBe(0);
}

function refuses(r: ReturnType<typeof emit>, m: string, field: string, recorded: unknown, current: unknown) {
  const src = m === "base" ? "Base" : source(m);
  const show = (v: unknown) => JSON.stringify(v) ?? "missing";
  expect(r.code, r.err).toBe(1);
  expect(r.err.trim()).toBe(`bend-emit-cl: stale interface for bend.${m} (${src}): ${field}: recorded ${show(recorded)}, current ${show(current)}; emit ${src} again`);
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-iface-")));
  out = path.join(dir, "out");
  ifaces = path.join(dir, "ifaces");
  fs.writeFileSync(source("a"), "import Base\n\ndef make(+n: U32) -> Maybe<U32>:\n  Some{n}\n");
  fs.writeFileSync(source("b"), "import Base\nimport ./a.bend as A\n\ndef next(+n: U32) -> Maybe<U32>:\n  A.make(n)\n");
  fs.writeFileSync(source("c"), "import Base\nimport ./b.bend as B\n\ndef run(+n: U32) -> Maybe<U32>:\n  B.next(n)\n");
  accepts(emit("--runtime-package", "bend.runtime", "--runtime", out));
  accepts(emit(...shared("bend.runtime"), "--base", out));
  accepts(module("a"));
  accepts(module("b"));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test("unchanged inputs produce byte-identical interfaces and still link", () => {
  accepts(module("c"));
  const names = ["base", "a", "b", "c"];
  expect(fs.readdirSync(ifaces).sort()).toEqual(names.map((m) => path.basename(file(m))).sort());
  const first = names.map((m) => fs.readFileSync(file(m)));
  expect(read("base").fingerprint.source).toBe(sha(fs.readFileSync(base)));
  expect(read("a").fingerprint.source).toBe(sha(fs.readFileSync(source("a"))));
  expect(read("b").fingerprint.imports).toContainEqual({ source: source("a"), hash: sha(first[1]) });
  expect(read("c").fingerprint.imports).not.toContainEqual({ source: source("a"), hash: sha(first[1]) });
  accepts(emit(...shared("bend.runtime"), "--base", out));
  for (const m of ["a", "b", "c"]) accepts(module(m));
  expect(names.map((m) => fs.readFileSync(file(m)))).toEqual(first);
});

test("refuses an interface without a fingerprint", () => {
  const data = read("a");
  delete data.fingerprint;
  write("a", data);
  refuses(module("b"), "a", "fingerprint", undefined, "schema 2");
});

test("refuses a different interface schema", () => {
  const data = read("a");
  data.fingerprint.schema = 3;
  write("a", data);
  refuses(module("b"), "a", "schema", 3, 2);
});

test("refuses an interface from a different emitter", () => {
  const data = read("a");
  const current = data.fingerprint.emitter;
  data.fingerprint.emitter = "different-emitter";
  write("a", data);
  refuses(module("b"), "a", "emitter", "different-emitter", current);
});

test("refuses a different runtime package", () => {
  const data = read("a");
  data.fingerprint.options.runtimePackage = "other.runtime";
  write("a", data);
  refuses(module("b"), "a", "options.runtimePackage", "other.runtime", "bend.runtime");
});

test("refuses a different Base package", () => {
  const data = read("a");
  data.fingerprint.options.basePackage = "other.base";
  write("a", data);
  refuses(module("b"), "a", "options.basePackage", "other.base", "bend.base");
});

test("refuses different arena modes for regular modules", () => {
  refuses(module("b", "bend.runtime", "--arena"), "a", "options.arena", false, true);
  accepts(module("a", "bend.runtime", "--arena")); // Base serves either mode.
  accepts(module("b", "bend.runtime", "--arena"));
});

test("refuses an interface after its source changes", () => {
  const recorded = read("a").fingerprint.source;
  fs.appendFileSync(source("a"), "\n# A changed\n");
  refuses(module("b"), "a", "source", recorded, sha(fs.readFileSync(source("a"))));
});

test("refuses B after its import A is changed and emitted again", () => {
  const recorded = sha(fs.readFileSync(file("a")));
  fs.appendFileSync(source("a"), "\n# A changed\n");
  accepts(module("a"));
  const current = sha(fs.readFileSync(file("a")));
  expect(current).not.toBe(recorded);
  refuses(module("c"), "b", `imports[${source("a")}]`, recorded, current);
  accepts(module("b"));
  accepts(module("c"));
});

test("ignores stale interfaces whose declarations are not used", () => {
  const data = read("a");
  delete data.fingerprint;
  write("a", data);
  // A is in the checked book, but none of its symbols is needed in this emit.
  fs.writeFileSync(source("c"), "import Base\nimport ./a.bend as A\n\ndef run(+n: U32) -> U32:\n  n\n");
  accepts(module("c"));
  expect(read("c").fingerprint.imports.map((dep: { source: string }) => dep.source)).not.toContain(source("a"));
});

test("an interface lists the functions of other modules its module refers to", () => {
  expect(read("a").uses).toEqual({});
  expect(read("b").uses).toEqual({ [source("a")]: ["make"] });
});

function exportsFile(table: Record<string, string[]>): string {
  const to = path.join(dir, "exports.json");
  fs.writeFileSync(to, JSON.stringify(table));
  return to;
}

test("--exports closes the defs it does not list, and an emit that refers to one is refused", () => {
  accepts(module("a", "bend.runtime", "--exports", exportsFile({})));
  expect(read("a").fns.make.closed).toBe(true);
  const r = module("b");
  expect(r.code, r.err).toBe(1);
  expect(r.err.trim()).toBe(
    `bend-emit-cl: bend.a (${source("a")}) keeps make to itself, and this core calls it: make is not in the export table (--exports) ${source("a")} was emitted with; make the table again and emit ${source("a")} again`,
  );
  accepts(module("a", "bend.runtime", "--exports", exportsFile({ [source("a")]: ["make"] })));
  expect(read("a").fns.make.closed).toBeUndefined();
  accepts(module("b", "bend.runtime", "--exports", exportsFile({ [source("a")]: ["make"] })));
  expect(read("b").fns.next.closed).toBe(true);
});

test("with --exports only a listed def keeps parameters that may hold a thunk", () => {
  const fixture = path.resolve(import.meta.dir, "fixtures/report.bend");
  const eager = (...flags: string[]) => {
    const r = Bun.spawnSync([process.execPath, cli, fixture, out, "--package", "bend.report", ...shared("bend.runtime"), "--report", "eager", ...flags]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return { lines: r.stdout.toString().split("\n").filter((l) => l.startsWith("eager ")), lisp: fs.readFileSync(path.join(out, "report.lisp"), "utf8") };
  };
  const open = "declined: parameter x may hold a thunk: with --iface a core of another module may call keep.ok and pass one";
  const none = eager();
  expect(none.lines).toContain(`eager keep.ok [$keep_ok]: ${open}`);
  expect(none.lines.filter((l) => l.includes(": applied"))).toEqual([]);
  const closed = eager("--exports", exportsFile({}));
  expect(closed.lines).toContain("eager keep.ok [$keep_ok]: applied, parameter x never holds a thunk");
  expect(closed.lines).toContain("eager keep.call [$keep_call]: declined: argument for x at the call in e.call is not cheap: it calls deep");
  const listed = eager("--exports", exportsFile({ [fixture]: ["keep.ok"] }));
  expect(listed.lines).toContain(`eager keep.ok [$keep_ok]: ${open}`);
  expect(listed.lines).toContain("eager e.ok [$e_ok]: applied, parameter k never holds a thunk");
  expect(listed.lisp).not.toBe(closed.lisp);
  expect(eager().lisp).toBe(none.lisp);
});

test("a type of another module in a public signature needs no interface of that module", () => {
  fs.writeFileSync(source("r"), "import Base\n\ntype R is Data:\n  R{n: Nat}\n");
  fs.writeFileSync(source("k"), "import Base\nimport ./r.bend as K\n\ndef keep(xs: List<&2, K.R>) -> List<&2, K.R>:\n  xs\n");
  accepts(module("k"));
  expect(read("k").uses).toEqual({});
});
