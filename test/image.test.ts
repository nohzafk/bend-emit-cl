import { defBody, defs, defText, flatBody, hasDef, requireDef } from "./def-text.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// An image: the modules of a manifest emitted in one run, each into its own file and package
// (docs/emit-shape-rfc.md). The fixture has three modules: a, lib/b which imports a, and c
// which imports both.
const ROOT = path.resolve(import.meta.dir, "..");
const CLI = path.join(ROOT, "src/emit-cl.ts");
const FIX = path.join(ROOT, "test/fixtures/image");
const SBCL = process.env.SBCL && fs.existsSync(process.env.SBCL) ? process.env.SBCL : (Bun.which("sbcl") ?? "sbcl");

let dir = "";
const file = (m: string) => fs.readFileSync(path.join(dir, m + ".lisp"), "utf8");
const run = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, CLI, ...args]);
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-")));
  const im = run("--image", path.join(FIX, "image.json"), dir, "--report", "reuse");
  if (im.code !== 0) throw new Error(im.err);
  fs.writeFileSync(path.join(dir, "report.txt"), im.out);
});

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("image origins use the source module's manifest id, even for a template instance elsewhere", () => {
  const b = file("lib/b");
  expect(requireDef(b, "$has").options).toContainEqual([":from", '"has"', '"lib/b:31"']);
  const listContainsLine =
    fs
      .readFileSync(path.join(ROOT, "vendor/bend/bend2/base.bend"), "utf8")
      .split("\n")
      .findIndex((l) => l.startsWith("def List.contains(")) + 1;
  expect(listContainsLine).toBeGreaterThan(0);
  expect(requireDef(b, "$list_contains_0").options).toEqual([[":from", '"List.contains"', `"base:${listContainsLine}"`]]);
  expect(requireDef(file("a"), "$out$mv").options).toContainEqual([":twin", "$out", '"record result in values"']);
});

test("an image is these files and no other", () => {
  const all: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else all.push(path.relative(dir, path.join(d, e.name)));
    }
  };
  walk(dir);
  // report.txt is this file's; a .fasl is of a test that loaded the image
  expect(all.filter((f) => f !== "report.txt" && !f.endsWith(".fasl")).sort()).toEqual(["NAMES.json", "a.lisp", "a.map.json", "base.lisp", "base.map.json", "c.lisp", "c.map.json", "lib/b.lisp", "lib/b.map.json", "runtime.lisp", "runtime.map.json"]);
});

test("an image has a file and a package for Base and for each module, under the module's id", () => {
  for (const [m, pkg] of [
    ["base", "bend.base"],
    ["a", "bend.a"],
    ["lib/b", "bend.lib.b"],
    ["c", "bend.c"],
  ] as const) {
    expect(file(m)).toContain(`(defpackage #:${pkg}\n  (:use #:cl #:bend.runtime)`);
    expect(JSON.parse(fs.readFileSync(path.join(dir, m + ".map.json"), "utf8")).package).toBe(pkg);
  }
});

test("a module writes its own names bare and another module's with that module's package", () => {
  const [a, b, c] = [file("a"), file("lib/b"), file("c")];
  expect(a).not.toContain("bend.a::");
  expect(b).not.toContain("bend.lib.b::");
  expect(c).not.toContain("bend.c::");
  // two modules have a record named Out: each has the plain symbol in its own package
  expect(a).toContain("(defstruct (out (:constructor make-out (n ok))");
  expect(b).toContain("(defstruct (out (:constructor make-out (a k))");
  expect(b).toContain("(the bend.a::out (out-a _o_0))");
  expect(b).toContain("(bend.a::out-n _t_0)");
  // a public entry has the def's name, without the module
  expect(requireDef(c, "total").params).toEqual(["a0"]);
  expect(defBody(c, "total")).toBe("($total (nat-in a0))");
  expect(c).toContain("(bend.lib.b::$sum_halves ");
});

test("the passes see the bodies of other modules: a twin is its def's module's, and an argument follows the callee's analysis", () => {
  const [a, b] = [file("a"), file("lib/b")];
  // a.halve returns a pair that lib/b takes apart at once
  expect(requireDef(a, "$halve$mv").params).toEqual(["_n_0"]);
  expect(flatBody(b, "$sum_halves")).toBe("(multiple-value-bind (_t_0 _t_1) (bend.a::$halve$mv _n_0) ($sum_of$s0 _t_0 _t_1))");
  // a.pick reads y on one path: its body is at the call in lib/b, and the square is computed on that path only
  expect(requireDef(b, "$lazy").params).toEqual(["_yes_0", "_n_0"]);
  expect(defBody(b, "$lazy")).toMatch(/^\(the bend-nat \(if _yes_0 _n_0 [^\n]*\(\* _n_0 _n_0\)/);
  expect(b).not.toContain("bend.a::$pick");
});

test("an instance of a template is the module's whose defs reach it first", () => {
  const [base, b, c] = [file("base"), file("lib/b"), file("c")];
  expect(requireDef(b, "$list_contains_0").params).toEqual(["_xs_0", "_x_0"]);
  const map = JSON.parse(fs.readFileSync(path.join(dir, "lib/b.map.json"), "utf8"));
  expect(map.functions.$LIST_CONTAINS_0.variant).toBe("template instance");
  expect(c).toContain("(bend.lib.b::$list_contains_0 ");
  expect(defs(c).some((d) => d.name.startsWith("$list_contains"))).toBe(false);
  expect(hasDef(base, "$list_contains_0")).toBe(false);
  // the template's helper is Base's, and its body is at the instance's call of it: the instance is a loop
  expect(hasDef(base, "$list_any_if")).toBe(true);
  expect(b).not.toContain("$list_any_if");
  expect(defBody(b, "$list_contains_0")).toContain("(again ");
});

test("a record is filled in place unless a module's defs reach an @unsafe def: Base's own, which no module calls, do not count", () => {
  expect(hasDef(file("base"), "$array_fork")).toBe(false);
  expect(fs.readFileSync(path.join(dir, "report.txt"), "utf8")).toContain("reuse bump [$a_bump]: applied, fills in b");
  expect(file("a")).toContain("(setf (box-v _b_0) $u0)");
  expect(file("a")).toContain("(defstruct (box (:constructor make-box (v w)) (:copier nil))\n  (v 0 :type bend-nat)\n");
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-forks-")));
  try {
    // Even with --full-base, unreached Array.fork in Base does not disable reuse
    const fullDir = path.join(tmp, "full");
    const rFull = run("--image", path.join(FIX, "image.json"), fullDir, "--full-base", "--report", "reuse");
    expect(rFull.code, rFull.err).toBe(0);
    expect(hasDef(fs.readFileSync(path.join(fullDir, "base.lisp"), "utf8"), "$array_fork")).toBe(true);
    expect(rFull.out).toContain("reuse bump [$a_bump]: applied, fills in b");

    // Reaching Array.fork disables reuse (both pruned default and --full-base)
    const r = run("--image", path.join(FIX, "image-forks.json"), path.join(tmp, "forks"), "--full-base", "--report", "reuse");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("reuse bump [$forks_bump]: declined: parameter b: a module of the image reaches an @unsafe def, Array.fork, which may use a record twice");
    const forks = fs.readFileSync(path.join(tmp, "forks", "forks.lisp"), "utf8");
    const base = fs.readFileSync(path.join(tmp, "forks", "base.lisp"), "utf8");
    expect(requireDef(base, "$map_bit_go$mv$cur0").options).toContainEqual([":twin", "$map_bit_go$mv", '"pair result in two values, string taken as a cursor"']);
    expect(forks).not.toContain("setf");
    expect(forks).toContain("(v 0 :type bend-nat :read-only t)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function evalImage(dir: string, modules: string[], form: string, clean: string[] = []) {
  const script = path.join(dir, "run.lisp");
  fs.writeFileSync(
    script,
    [
      ...["runtime", "base", ...modules].map((m) => {
        const source = JSON.stringify(path.join(dir, m + ".lisp"));
        if (!clean.includes(m)) return `(load (compile-file ${source}))`;
        return `(multiple-value-bind (fasl warnings-p failure-p) (compile-file ${source})
                  (when (or warnings-p failure-p) (error "Compilation was not clean: ~a" ${source}))
                  (load fasl))`;
      }),
      form,
    ].join("\n"),
  );
  const proc = Bun.spawn([SBCL, "--script", script], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

test.each([
  ["tail", "0", "7"],
  ["collect", "nil", "(3 3 3)"],
  ["buffer", '""', '"xxx!"'],
  ["frame", "0", "7"],
])(
  "%s-loop inlines across image packages",
  async (kind, seed, expected) => {
    const a = file("a");
    const c = file("c");
    const callee = `$loop_${kind}`;
    const caller = `$run_${kind}`;
    const entry = `run-${kind}`;
    const def = requireDef(a, callee);
    expect(def.inline).toBe(true);
    const loop = def.body.at(-1);
    expect(Array.isArray(loop) && loop[0]).toBe(`${kind}-loop`);
    expect(defBody(c, caller)).toContain(`(declare (inline bend.a::${callee}))`);
    expect(defBody(c, caller)).toContain(`(bend.a::${callee} `);

    // Compile just this caller in c's package so an error in another caller cannot mask its result.
    const module = `c-${kind}`;
    const source = path.join(dir, module + ".lisp");
    const header = c.slice(0, defs(c)[0]!.start);
    fs.writeFileSync(source, [header, defText(c, caller), defText(c, entry)].join("\n"));
    try {
      const { out, err, code } = await evalImage(dir, ["a", module], `(format t "~%RESULT ~s~%" (bend.c:${entry} 1 3 ${seed}))`, ["a", module]);
      expect(code, err).toBe(0);
      expect(out.split("\n").find((l) => l.startsWith("RESULT"))).toBe(`RESULT ${expected}`);
    } finally {
      fs.rmSync(source, { force: true });
      fs.rmSync(path.join(dir, module + ".fasl"), { force: true });
    }
  },
  30_000,
);

describe("loop macros ignore foreign type names", () => {
  let localDir = "";
  beforeAll(() => {
    localDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-local-names-")));
    const im = run("--image", path.join(FIX, "local-names/image.json"), localDir);
    if (im.code !== 0) throw new Error(im.err);
  });
  afterAll(() => {
    if (localDir) fs.rmSync(localDir, { recursive: true, force: true });
  });

  test.each([
    ["tail", "tail", "again", "11"],
    ["collect", "collect", "collect", "(8 3)"],
    ["save", "frame", "save", "11"],
    ["yield", "frame", "yield", "11"],
  ])(
    "%s module compiles cleanly and computes its result",
    async (module, kind, name, expected) => {
      const source = fs.readFileSync(path.join(localDir, module + ".lisp"), "utf8");
      const loop = flatBody(source, "$walk");
      const type = `bend.foreign::${name}`;
      expect(loop).toContain(`(${kind}-loop `);
      const typeAt = loop.indexOf(`(the ${type} `);
      expect(typeAt).toBeGreaterThan(-1);
      expect(loop.indexOf(`(${name} `)).toBeGreaterThan(typeAt);
      if (name === "yield") {
        // The unwinder reads a saved foreign value under its type before calling the hole.
        expect(loop).toMatch(/\(resume \(\([^ ]+ bend\.foreign::yield\)\) \(yield /);
      }

      const { out, err, code } = await evalImage(localDir, ["foreign", module], `(format t "~%RESULT ~s~%" (bend.${module}:start 3))`, ["foreign", module]);
      expect(code, err).toBe(0);
      expect(err).not.toMatch(/warning/i);
      expect(out.split("\n").find((l) => l.startsWith("RESULT"))).toBe(`RESULT ${expected}`);
    },
    30_000,
  );
});

test("the image loads in SBCL in the manifest's order and computes what the modules define", async () => {
  const forms = [
    "(bend.c:total 9)", // 9 = 4 * 2 + 1: 4 + 1; and 9 + (9 + 1)
    "(bend.c:unwrap 7)",
    "(bend.lib.b:lazy t 5)",
    "(bend.lib.b:lazy nil 5)",
    "(bend.lib.b:has 4 3)", // under(4, 3) is false; under(0, 3) is true
    "(bend.c:has 4 3)",
    "(bend.a:out-n (bend.lib.b:out-a (bend.lib.b:both 6)))",
    "(bend.lib.b:out-k (bend.lib.b:both 6))",
    "(bend.a:out-p (bend.lib.b:both 6))",
    "(bend.a:box-v (bend.a:bump (bend.a:make-box 1 2)))",
  ];
  const { out, err, code } = await evalImage(dir, ["a", "lib/b", "c"], `(format t "~%RESULT ~s~%" (list ${forms.join(" ")}))`);
  expect(
    out.split("\n").find((l) => l.startsWith("RESULT")),
    err + out.slice(-2000),
  ).toBe("RESULT (24 7 5 25 T NIL 6 7 NIL 2)");
  expect(code).toBe(0);
}, 120_000);

test("an image resolves a hash import from BendHub's cache to the manifest's module", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-hub-"));
  try {
    const lib = path.join(tmp, "lib");
    const hash = "0x0123456789abcdef0123456789abcdef";
    const cached = path.join(lib, hash);
    fs.mkdirSync(cached, { recursive: true });
    fs.writeFileSync(path.join(cached, "half.bend"), ["import Base", "", "def half(+n: U32) -> U32:", "  (n / 2 : U32)", ""].join("\n"));
    fs.writeFileSync(path.join(cached, "m.bend"), ["import Base", "import ./half.bend as H", "", "def twice(+n: U32) -> U32:", "  (H.half(n) + (n * 2 : U32) : U32)", ""].join("\n"));
    fs.writeFileSync(path.join(tmp, "core.bend"), ["import Base", `import ${hash}/m.bend as M`, "", "def run(+n: U32) -> U32:", "  (M.twice(n) + 1 : U32)", ""].join("\n"));
    const manifest = path.join(tmp, "image.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        runtime: "bend.runtime",
        base: { package: "bend.base", file: "base.lisp" },
        modules: [
          { id: "half", package: "hub.half", source: path.join(cached, "half.bend") },
          { id: "m", package: "hub.m", source: path.join(cached, "m.bend") },
          { id: "core", package: "hub.core", source: "core.bend" },
        ],
      }),
    );
    const out = path.join(tmp, "out");
    const image = Bun.spawnSync([process.execPath, CLI, "--image", manifest, out], { env: { ...process.env, BEND_LIB: lib } });
    expect(image.exitCode, image.stderr.toString()).toBe(0);
    const src = fs.readFileSync(path.join(out, "core.lisp"), "utf8");
    expect(src).toContain("hub.m::");
    expect(defs(src).some((d) => d.name.startsWith("$twice"))).toBe(false);
    const result = await evalImage(out, ["half", "m", "core"], '(format t "RUN=~a~%" (hub.core:run 10))');
    expect(result.code, result.err + "\n" + result.out).toBe(0);
    expect(result.out).toContain("RUN=26"); // 10/2 + 20 + 1
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("--full-base emits all of Base, matches base.full, and Array.fork signals when it uses its array twice", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-full-base-")));
  try {
    const outCli = path.join(tmp, "cli");
    const rCli = run("--image", path.join(FIX, "image.json"), outCli, "--full-base");
    expect(rCli.code, rCli.err).toBe(0);

    // manifest base.full: true produces the exact same base.lisp as --full-base
    const m = JSON.parse(fs.readFileSync(path.join(FIX, "image.json"), "utf8"));
    m.base.full = true;
    m.modules = m.modules.map((x: { source: string }) => ({ ...x, source: path.join(FIX, x.source) }));
    const manifest = path.join(tmp, "image-full.json");
    fs.writeFileSync(manifest, JSON.stringify(m));
    const outMan = path.join(tmp, "man");
    const rMan = run("--image", manifest, outMan);
    expect(rMan.code, rMan.err).toBe(0);

    const baseFull = fs.readFileSync(path.join(outCli, "base.lisp"), "utf8");
    expect(fs.readFileSync(path.join(outMan, "base.lisp"), "utf8")).toBe(baseFull);
    expect(file("base").length).toBeLessThan(baseFull.length / 10);

    // Array.join is @unsafe and uses each array once: it is emitted as any def.
    expect(requireDef(baseFull, "$array_join").params).toEqual(["_a_0", "_b_0"]);
    const result = await evalImage(outCli, [], '(handler-case (progn (bend.base::$array_fork (vector 1 2)) (write-line "NO ERROR")) (error (e) (format t "ERR: ~a~%" e)))');
    expect(result.code, result.err + "\n" + result.out).toBe(0);
    expect(result.out).toContain("ERR: bend: @unsafe def Array.fork uses a (Array<T>) more than once: duplicating a non-Data value is not supported");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("a manifest's module that imports a file outside the manifest is refused", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-bad-")));
  try {
    const m = JSON.parse(fs.readFileSync(path.join(FIX, "image.json"), "utf8"));
    m.modules = m.modules.filter((x: { id: string }) => x.id !== "a").map((x: { source: string }) => ({ ...x, source: path.join(FIX, x.source) }));
    fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify(m));
    const r = run("--image", path.join(tmp, "image.json"), path.join(tmp, "out"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("manifest: ");
    expect(r.err).toContain("a.bend");
    expect(fs.existsSync(path.join(tmp, "out"))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// A manifest of the fixture's modules, changed, in a directory of its own; what the emitter says of it.
function refused(change: (m: { base: { file: string }; modules: { id: string; package: string; source: string }[] }) => void) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-bad-")));
  try {
    const m = JSON.parse(fs.readFileSync(path.join(FIX, "image.json"), "utf8"));
    m.modules = m.modules.map((x: { source: string }) => ({ ...x, source: path.join(FIX, x.source) }));
    change(m);
    fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify(m));
    const r = run("--image", path.join(tmp, "image.json"), path.join(tmp, "out"));
    expect(r.code).toBe(1);
    expect(fs.existsSync(path.join(tmp, "out"))).toBe(false);
    return r.err.trim();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a manifest that lists a module before a module it imports is refused: the files load in the manifest's order", () => {
  const err = refused((m) => m.modules.reverse());
  expect(err).toContain("c.bend:2: c imports a, which the manifest lists after it: a module comes after the modules it imports");
});

test("a manifest whose module would be written over another file of the image is refused", () => {
  expect(
    refused((m) => {
      m.modules[0]!.id = "base";
    }),
  ).toBe("manifest: module base is written to base.lisp, which is the file of Base");
  expect(
    refused((m) => {
      m.modules[0]!.id = "Runtime";
    }),
  ).toBe("manifest: module Runtime is written to Runtime.lisp, which is the file of the runtime");
  expect(
    refused((m) => {
      m.modules[2]!.id = "A";
    }),
  ).toBe("manifest: module A is written to A.lisp, which is the file of module a");
  // a file of the image as a directory of another
  expect(
    refused((m) => {
      m.modules[2]!.id = "a.lisp/c";
    }),
  ).toBe("manifest: the file of module a.lisp/c is under a.lisp, which is a file of module a");
  expect(
    refused((m) => {
      m.modules[2]!.id = "A.map.json/c";
    }),
  ).toBe("manifest: the file of module A.map.json/c is under a.map.json, which is a file of module a");
  expect(
    refused((m) => {
      m.modules[0]!.id = "runtime.lisp/a";
    }),
  ).toBe("manifest: the file of module runtime.lisp/a is under runtime.lisp, which is a file of the runtime");
  expect(
    refused((m) => {
      m.base.file = "c.lisp/base.lisp";
    }),
  ).toBe("manifest: the file of Base is under c.lisp, which is a file of module c");
  expect(
    refused((m) => {
      m.base.file = "../base.lisp";
    }),
  ).toBe("manifest: base.file ../base.lisp: a file name under the output directory that ends in .lisp");
});

test("--image does not take --package", () => {
  const r = run("--image", path.join(FIX, "image.json"), path.join(dir, "x"), "--package", "bend.custom");
  expect(r.code).toBe(1);
  expect(r.err).toContain("--image <manifest> takes an output directory, and no core or --package");
});

test("an image has its runtime's file, and NAMES.json says the files in load order and each module's names", () => {
  expect(fs.readFileSync(path.join(dir, "runtime.lisp"), "utf8")).toContain("(defpackage #:bend.runtime");
  const names = JSON.parse(fs.readFileSync(path.join(dir, "NAMES.json"), "utf8"));
  expect(names.runtime).toEqual({ package: "bend.runtime", file: "runtime.lisp" });
  expect(names.modules.map((m: any) => [m.id, m.file, m.package])).toEqual([
    ["base", "base.lisp", "bend.base"],
    ["a", "a.lisp", "bend.a"],
    ["lib/b", "lib/b.lisp", "bend.lib.b"],
    ["c", "c.lisp", "bend.c"],
  ]);
  const c = names.modules[3];
  expect(names.modules.map((m: { source: string }) => m.source)).toEqual(["Base", ...["a.bend", "b.bend", "c.bend"].map((src) => path.relative(dir, path.join(FIX, src)).split(path.sep).join("/"))]);
  expect(c.pubs.total).toBe("total");
  // each of the two records named Out is in its own module's table
  expect(names.modules[1].ctors.Out).toBe("out");
  expect(names.modules[2].ctors.Out).toBe("out");
});

test("the conformance harness tests a module as it is in the image", () => {
  const r = Bun.spawnSync([process.execPath, path.join(ROOT, "test/conformance.ts"), path.join(FIX, "b.bend"), "--modules", dir, "--cases", "10", "--no-record"]);
  const out = r.stdout.toString() + r.stderr.toString();
  // Bend's own runner may leave a deep case out; none may differ
  expect(out).toMatch(/6 functions, 6 compared, 0 skipped; 60 cases, (60|59) equal, 0 differ/);
  expect(r.exitCode).toBe(0);
}, 120_000);

test("the conformance harness compiles a module again when its compiled file is older than the module's file", () => {
  // what an earlier emit into this directory would have left
  const fasl = path.join(dir, "lib/b.fasl");
  fs.writeFileSync(fasl, "not a fasl");
  fs.utimesSync(fasl, new Date(2000, 0, 1), new Date(2000, 0, 1));
  const r = Bun.spawnSync([process.execPath, path.join(ROOT, "test/conformance.ts"), path.join(FIX, "b.bend"), "--modules", dir, "--cases", "3", "--no-record"]);
  const out = r.stdout.toString() + r.stderr.toString();
  expect(out).toMatch(/6 functions, 6 compared, 0 skipped; 18 cases, 18 equal, 0 differ/);
  expect(r.exitCode).toBe(0);
}, 120_000);

test("the conformance harness names a module's own constructor as the image does, where the module alone would name it otherwise", () => {
  // Base's Some is bend-some in Lisp; alone, a module's own Bend_some would give way to it
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-own-")));
  try {
    const core = path.join(tmp, "local.bend");
    fs.writeFileSync(core, ["import Base", "", "type Local is Data:", "  Bend_some{n: Nat}", "", "def read(v: Local) -> Nat:", "  match v:", "    case Bend_some{n}:", "      n", ""].join("\n"));
    fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify({ runtime: "bend.runtime", base: { package: "bend.base", file: "base.lisp" }, modules: [{ id: "local", package: "bend.local", source: "local.bend" }] }));
    const out = path.join(tmp, "out");
    const im = run("--image", path.join(tmp, "image.json"), out);
    expect(im.code, im.err).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(out, "NAMES.json"), "utf8")).modules[1].ctors.Bend_some).toBe("bend-some");
    const r = Bun.spawnSync([process.execPath, path.join(ROOT, "test/conformance.ts"), core, "--modules", out, "--cases", "3", "--no-record"]);
    const text = r.stdout.toString() + r.stderr.toString();
    expect(text).toMatch(/1 functions, 1 compared, 0 skipped; 3 cases, 3 equal, 0 differ/);
    expect(r.exitCode, text).toBe(0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("an @unsafe def of a module that uses another module's record twice is refused", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-unsafe-")));
  try {
    const safe = ["import Base", "", "type R is Type:", "  R{n: U32, w: U32}", "", "def bump(o: R) -> R:", "  R{+n, +w} = o", "  R{(n + 1 : U32), w}", "", "def val(o: R) -> U32:", "  R{+n, +w} = o", "  n", ""];
    fs.writeFileSync(path.join(tmp, "safe.bend"), safe.join("\n"));
    fs.writeFileSync(path.join(tmp, "safe_pair.bend"), [...safe, "def copy(o: R) -> R & U32:", "  R{+n, +w} = o", "  (R{n, w}, 0)", ""].join("\n"));
    const tail = ["def run(+n: U32) -> U32:", "  during(S.R{n, 0})", ""];
    const cores: [string, string, string[]][] = [
      // bump fills in o's cell, so val(o) would read the bumped field
      ["c", "safe", ["@unsafe", "def during(+o: S.R) -> U32:", "  +z = S.val(S.bump(o))", "  (S.val(o) + (z * 100 : U32) : U32)", "", ...tail]],
      ["during", "safe", ["@unsafe", "def during(+o: S.R) -> U32:", "  S.R{+n, +w} = o", "  +z = S.val(S.bump(o))", "  r = {S.R{n, w} : S.R}", "  (S.val(r) + (z * 100 : U32) : U32)", "", ...tail]],
      ["outer", "safe_pair", ["def use(r: S.R & U32, o: S.R) -> U32:", "  (x, ignored) = r", "  +a = S.val(S.bump(x))", "  +b = S.val(o)", "  (a + (b * 100 : U32) : U32)", "", "@unsafe", "def during(+o: S.R) -> U32:", "  use(S.copy(o), o)", "", ...tail]],
    ];
    for (const [core, lib, body] of cores) {
      fs.writeFileSync(path.join(tmp, `${core}.bend`), ["import Base", `import ./${lib}.bend as S`, "", ...body].join("\n"));
      const manifest = path.join(tmp, `${core}.json`);
      fs.writeFileSync(
        manifest,
        JSON.stringify({
          runtime: "bend.runtime",
          base: { package: "bend.base", file: "base.lisp" },
          modules: [
            { id: lib, package: `unsafe.${lib}`, source: `${lib}.bend` },
            { id: core, package: `unsafe.${core}`, source: `${core}.bend` },
          ],
        }),
      );
      const r = run("--image", manifest, path.join(tmp, `out-${core}`));
      expect(r.code, core).toBe(1);
      expect(r.err, core).toMatch(/@unsafe def \S*during uses o \(S\.R\) more than once: duplicating a non-Data value is not supported/);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 60_000);

test("--image prunes Base by default: emits only reachable Base defs and ADTs", () => {
  const base = file("base");

  // Unused Base defs and ADTs are dropped; reached ones stay with their image symbol names
  expect(hasDef(base, "$array_fork")).toBe(false);
  expect(hasDef(base, "$array_join")).toBe(false);
  expect(base).not.toContain("(defstruct (mtip ");
  expect(base).not.toContain("(defstruct (pix ");
  expect(base).not.toContain("(defstruct (fail ");
  expect(base).toContain("(deftype bend-some () '(not none))");
  expect(base).toContain("(defstruct (none ");
  expect(base).toContain("(deftype maybe () '(or none bend-some))");
  expect(hasDef(base, "$list_any_if")).toBe(true);

  const names = JSON.parse(fs.readFileSync(path.join(dir, "NAMES.json"), "utf8"));
  const baseNames = names.modules[0];
  expect(baseNames.id).toBe("base");
  expect(baseNames.types.Maybe).toBe("maybe");
  expect(baseNames.ctors.Some).toBe("bend-some");
  expect(baseNames.ctors.None).toBe("none");
  expect(baseNames.types.Map).toBeUndefined();
  expect(baseNames.types.Image).toBeUndefined();
});

test("default Base pruning keeps Base ADTs reached only through public signatures, module ADT fields, transitive Base fields, and F32.read", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-prune-adts-")));
  try {
    fs.writeFileSync(
      path.join(tmp, "sig.bend"),
      [
        "import Base",
        "",
        "# Unused module ADT whose field mentions Event, which itself holds Tool",
        "type Carrier is Data:",
        "  Carrier{ev: Event}",
        "",
        "# Public signature mentions Result inside List without constructing or matching it",
        "def count_results(xs: List<&2, Result<&2, &2, U32, Nat>>) -> Nat:",
        "  List.length(&2, Result<&2, &2, U32, Nat>, xs)",
        "",
        "# Intrinsic F32.read returns Maybe<F32> without explicit Some/None in source",
        "def parse_f32(s: String) -> Maybe<&2, F32>:",
        "  F32.read(s)",
        "",
      ].join("\n"),
    );
    const manifest = path.join(tmp, "image.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        runtime: "bend.runtime",
        base: { package: "bend.base", file: "base.lisp" },
        modules: [{ id: "sig", package: "bend.sig", source: "sig.bend" }],
      }),
    );
    const outDir = path.join(tmp, "out");
    const r = run("--image", manifest, outDir);
    expect(r.code, r.err).toBe(0);

    const base = fs.readFileSync(path.join(outDir, "base.lisp"), "utf8");
    expect(base).toContain("(deftype result () '(or fail done))");
    expect(base).toContain("(deftype event () ");
    expect(base).toContain("(deftype tool () ");
    expect(base).toContain("(deftype maybe () '(or none bend-some))");
    expect(base).not.toContain("(defstruct (mtip ");
    expect(base).not.toContain("(defstruct (pix ");
    expect(base).not.toContain("(deftype either ");
    expect(base).not.toContain("(deftype poll ");

    const res = await evalImage(
      outDir,
      ["sig"],
      [
        "(let* ((n (bend.sig:count-results (list (bend.base:make-done 7) (bend.base:make-fail 1))))",
        "       (c (bend.sig:make-carrier bend.base:+bend-close+))",
        '       (f (bend.sig:parse-f32 "1.5")))',
        '  (format t "~%OUT ~a ~a ~a ~a~%" n (bend.base:bend-close-p (bend.sig:carrier-ev c)) (bend.base:tool-mouse-p bend.base:+tool-mouse+) (bend.base:bend-some-value f)))',
      ].join("\n"),
    );
    expect(res.code, res.err + "\n" + res.out).toBe(0);
    expect(res.out).toContain("OUT 2 T T 1.5");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("default Base pruning with zero Base defs and zero Base ADTs emits a warning-free empty base.lisp", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-prune-empty-")));
  try {
    fs.writeFileSync(path.join(tmp, "bare.bend"), ["import Base", "", "def inc(+n: U32) -> U32:", "  (n + 1 : U32)", ""].join("\n"));
    const manifest = path.join(tmp, "image.json");
    fs.writeFileSync(
      manifest,
      JSON.stringify({
        runtime: "bend.runtime",
        base: { package: "bend.base", file: "base.lisp" },
        modules: [{ id: "bare", package: "bend.bare", source: "bare.bend" }],
      }),
    );
    const outDir = path.join(tmp, "out");
    const r = run("--image", manifest, outDir);
    expect(r.code, r.err).toBe(0);

    const base = fs.readFileSync(path.join(outDir, "base.lisp"), "utf8");
    expect(base).toContain("(defpackage #:bend.base\n  (:use #:cl #:bend.runtime))");
    expect(base).not.toContain("(:export");
    expect(base).not.toContain("(defstruct ");
    expect(defs(base)).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(path.join(outDir, "base.map.json"), "utf8")).functions).toEqual({});
    const names = JSON.parse(fs.readFileSync(path.join(outDir, "NAMES.json"), "utf8"));
    expect(names.modules[0].ctors).toEqual({});
    expect(names.modules[0].types).toEqual({});

    // Verify zero SBCL compile warnings across runtime, empty base, and module
    const script = path.join(outDir, "check.lisp");
    fs.writeFileSync(
      script,
      [...["runtime", "base", "bare"].map((m) => `(multiple-value-bind (fasl warn fail) (compile-file ${JSON.stringify(path.join(outDir, m + ".lisp"))}) (when (or warn fail) (error "compile-file ~a warn=~a fail=~a" ${JSON.stringify(m)} warn fail)) (load fasl))`), '(format t "~%INC=~a~%" (bend.bare:inc 41))'].join(
        "\n",
      ),
    );
    const proc = Bun.spawn([SBCL, "--script", script], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, err + "\n" + out).toBe(0);
    expect(out).toContain("INC=42");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("default Base pruning still keeps a reached @unsafe Base def (Array.fork) and declines reuse", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-prune-forks-")));
  try {
    const r = run("--image", path.join(FIX, "image-forks.json"), tmp, "--report", "reuse");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("reuse bump [$forks_bump]: declined: parameter b: a module of the image reaches an @unsafe def, Array.fork, which may use a record twice");
    const base = fs.readFileSync(path.join(tmp, "base.lisp"), "utf8");
    expect(hasDef(base, "$array_fork")).toBe(true);
    expect(hasDef(base, "$array_join")).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("--full-base without --image and non-boolean base.full are refused", () => {
  const r = run(path.join(FIX, "a.bend"), path.join(dir, "nope"), "--full-base");
  expect(r.code).toBe(1);
  expect(r.err).toContain("--full-base is only for --image");

  expect(
    refused((m) => {
      (m.base as Record<string, unknown>).full = "yes";
    }),
  ).toBe("manifest: base.full is a boolean");
});

test("an importOnly module has no public entries and holds only the defs other modules reach; the other modules are as before", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-import-only-")));
  try {
    const m = JSON.parse(fs.readFileSync(path.join(FIX, "image.json"), "utf8"));
    m.modules = m.modules.map((x: { id: string; source: string }) => ({ ...x, source: path.join(FIX, x.source), ...(x.id === "a" ? { importOnly: true } : {}) }));
    fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify(m));
    const outDir = path.join(tmp, "out");
    const r = run("--image", path.join(tmp, "image.json"), outDir);
    expect(r.code, r.err).toBe(0);
    const a = fs.readFileSync(path.join(outDir, "a.lisp"), "utf8");
    // a's public entries are gone, and so is bump, which only its entry reached
    for (const pub of ["halve", "pick", "out", "bump", "under", "wrap", "loop-tail"]) expect(hasDef(a, pub)).toBe(false);
    expect(hasDef(file("a"), "$bump")).toBe(true);
    expect(hasDef(a, "$bump")).toBe(false);
    for (const reached of ["$halve", "$out", "$under", "$wrap", "$loop_tail"]) expect(hasDef(a, reached)).toBe(true);
    expect(a).not.toContain("#:bump");
    // its data types stay: the other modules' code builds and reads them
    expect(a).toContain("(defstruct (out (:constructor make-out (n ok))");
    const names = JSON.parse(fs.readFileSync(path.join(outDir, "NAMES.json"), "utf8"));
    expect(names.modules.find((x: { id: string }) => x.id === "a").pubs).toEqual({});
    // the modules without the flag are emitted byte for byte as without it
    for (const f of ["lib/b", "c", "runtime"]) expect(fs.readFileSync(path.join(outDir, f + ".lisp"), "utf8"), f).toBe(file(f));
    const { out, err, code } = await evalImage(outDir, ["a", "lib/b", "c"], '(format t "~%RESULT ~s~%" (list (bend.c:total 9) (bend.c:unwrap 7) (bend.c:has 4 3) (bend.lib.b:out-k (bend.lib.b:both 6))))', ["a"]);
    expect(
      out.split("\n").find((l) => l.startsWith("RESULT")),
      err + out.slice(-2000),
    ).toBe("RESULT (24 7 NIL 7)");
    expect(code).toBe(0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("a module's importOnly is a boolean", () => {
  expect(
    refused((m) => {
      (m.modules[0] as Record<string, unknown>).importOnly = "yes";
    }),
  ).toBe("manifest: module a: importOnly is a boolean");
});

test("a module with entries has those public entries, only the defs reached and only the data types reached; the other modules are as before", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-entries-")));
  try {
    const m = JSON.parse(fs.readFileSync(path.join(FIX, "image.json"), "utf8"));
    const entries: Record<string, string[]> = { a: [], c: ["total"] };
    m.modules = m.modules.map((x: { id: string; source: string }) => ({ ...x, source: path.join(FIX, x.source), ...(entries[x.id] ? { entries: entries[x.id] } : {}) }));
    fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify(m));
    const outDir = path.join(tmp, "out");
    const r = run("--image", path.join(tmp, "image.json"), outDir);
    expect(r.code, r.err).toBe(0);
    const a = fs.readFileSync(path.join(outDir, "a.lisp"), "utf8");
    // a names no entry: its defs are those the other modules' entries reach; wrap and loop_tail only c's unwrap and run_tail did
    for (const pub of ["halve", "pick", "out", "bump", "under", "wrap", "loop-tail"]) expect(hasDef(a, pub)).toBe(false);
    for (const gone of ["$bump", "$wrap", "$loop_tail"]) expect(hasDef(a, gone)).toBe(false);
    for (const reached of ["$halve", "$out", "$under", "$pick"]) expect(hasDef(a, reached)).toBe(true);
    // Out is in a field of lib/b's Out; Box only in the signature of bump, which nothing reaches
    expect(a).toContain("(defstruct (out (:constructor make-out (n ok))");
    expect(file("a")).toContain("make-box");
    expect(a).not.toContain("make-box");
    // c names total: unwrap, has and the run loops are gone, and or_zero, which only unwrap reached
    const c = fs.readFileSync(path.join(outDir, "c.lisp"), "utf8");
    expect(hasDef(c, "total")).toBe(true);
    for (const gone of ["unwrap", "has", "run-tail", "$unwrap", "$or_zero", "$run_tail"]) expect(hasDef(c, gone)).toBe(false);
    const names = JSON.parse(fs.readFileSync(path.join(outDir, "NAMES.json"), "utf8"));
    expect(names.modules.find((x: { id: string }) => x.id === "a").pubs).toEqual({});
    expect(names.modules.find((x: { id: string }) => x.id === "a").types).toEqual({ Out: "out" });
    expect(names.modules.find((x: { id: string }) => x.id === "c").pubs).toEqual({ total: "total" });
    // a module without entries is emitted byte for byte as without them
    for (const f of ["lib/b", "runtime"]) expect(fs.readFileSync(path.join(outDir, f + ".lisp"), "utf8"), f).toBe(file(f));
    const { out, err, code } = await evalImage(outDir, ["a", "lib/b", "c"], '(format t "~%RESULT ~s~%" (list (bend.c:total 9) (bend.lib.b:out-k (bend.lib.b:both 6))))', ["a", "c"]);
    expect(
      out.split("\n").find((l) => l.startsWith("RESULT")),
      err + out.slice(-2000),
    ).toBe("RESULT (24 7)");
    expect(code).toBe(0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 120_000);

test("a data type named in entries is kept with its constructors, and a def named is a public entry", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-entries-")));
  try {
    const m = JSON.parse(fs.readFileSync(path.join(FIX, "image.json"), "utf8"));
    m.modules = m.modules.map((x: { id: string; source: string }) => ({ ...x, source: path.join(FIX, x.source), ...(x.id === "a" ? { entries: ["Box", "pick"] } : {}) }));
    fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify(m));
    const outDir = path.join(tmp, "out");
    const r = run("--image", path.join(tmp, "image.json"), outDir);
    expect(r.code, r.err).toBe(0);
    const a = fs.readFileSync(path.join(outDir, "a.lisp"), "utf8");
    expect(a).toContain("make-box");
    expect(hasDef(a, "pick")).toBe(true);
    for (const pub of ["halve", "out", "bump"]) expect(hasDef(a, pub)).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a module's entries are a list of names of its public defs and data types, and not with importOnly", () => {
  expect(
    refused((m) => {
      (m.modules[0] as Record<string, unknown>).entries = "halve";
    }),
  ).toBe("manifest: module a: entries is a list of names");
  expect(
    refused((m) => {
      Object.assign(m.modules[0] as Record<string, unknown>, { entries: [], importOnly: true });
    }),
  ).toBe("manifest: module a: importOnly and entries do not go together (importOnly is entries [] with every data type kept)");
  expect(
    refused((m) => {
      (m.modules[0] as Record<string, unknown>).entries = ["halve", "nope"];
    }),
  ).toBe("bend-emit-cl: module a: entry nope is no public def or data type of it");
});
