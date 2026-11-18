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
  refuses(module("b"), "a", "fingerprint", undefined, "schema 1");
});

test("refuses a different interface schema", () => {
  const data = read("a");
  data.fingerprint.schema = 2;
  write("a", data);
  refuses(module("b"), "a", "schema", 2, 1);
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
