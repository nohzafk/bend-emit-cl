import { afterAll, beforeAll, expect, test } from "bun:test";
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

test("an image has a file and a package for Base and for each module, under the module's id", () => {
  for (const [m, pkg] of [["base", "bend.base"], ["a", "bend.a"], ["lib/b", "bend.lib.b"], ["c", "bend.c"]] as const) {
    expect(file(m)).toContain(`(defpackage #:${pkg}\n  (:use #:cl #:bend.runtime)`);
    expect(JSON.parse(fs.readFileSync(path.join(dir, m + ".map.json"), "utf8")).package).toBe(pkg);
  }
  expect(fs.existsSync(path.join(dir, "bend.a.iface.json"))).toBe(false);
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
  expect(c).toContain("(defun total (a0)\n  ($total (nat-in a0)))");
  expect(c).toContain("(bend.lib.b::$sum_halves ");
});

test("the passes see the bodies of other modules: a twin is its def's module's, and an argument follows the callee's analysis", () => {
  const [a, b] = [file("a"), file("lib/b")];
  // a.halve returns a pair that lib/b takes apart at once
  expect(a).toContain("(defun $halve$mv (_n_0)");
  expect(b).toContain("(multiple-value-bind (_t_0 _t_1) (bend.a::$halve$mv _n_0) ($sum_of$s0 _t_0 _t_1))");
  // a.pick reads y on one path: the caller in lib/b delays it, and passes x, which is a value, as it is
  expect(b).toMatch(/\(bend\.a::\$pick _yes_0 \(bpass _n_0\) \(make-bthunk \(lambda \(\) /);
});

test("an instance of a template is the module's whose defs reach it first", () => {
  const [base, b, c] = [file("base"), file("lib/b"), file("c")];
  expect(b).toContain("(defun $list_contains_0 (_xs_0 _x_0)");
  expect(b).toContain(", template instance\n(defun $list_contains_0");
  expect(c).toContain("(bend.lib.b::$list_contains_0 ");
  expect(c).not.toContain("(defun $list_contains");
  expect(base).not.toContain("(defun $list_contains_0");
  // the template's helper is Base's
  expect(base).toContain("(defun $list_any_if ");
  expect(b).toContain("(bend.base::$list_any_if ");
});

test("a record is filled in place unless a module's defs reach an @unsafe def: Base's own, which no module calls, do not count", () => {
  // Base has Array.fork, and an image has every def of Base
  expect(file("base")).toContain("(defun $array_fork ");
  expect(fs.readFileSync(path.join(dir, "report.txt"), "utf8")).toContain("reuse bump [$a_bump]: applied, fills in b");
  expect(file("a")).toContain("(setf (box-v _b_0) $u0)");
  expect(file("a")).toContain("(defstruct (box (:constructor make-box (v w)) (:copier nil))\n  (v 0 :type bend-nat)\n");
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-image-forks-")));
  try {
    const r = run("--image", path.join(FIX, "image-forks.json"), tmp, "--report", "reuse");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("reuse bump [$forks_bump]: declined: parameter b: a module of the image reaches an @unsafe def, Array.fork, which may use a record twice");
    const forks = fs.readFileSync(path.join(tmp, "forks.lisp"), "utf8");
    expect(forks).not.toContain("setf");
    expect(forks).toContain("(v 0 :type bend-nat :read-only t)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the image loads in SBCL in the manifest's order and computes what the modules define", async () => {
  const script = path.join(dir, "run.lisp");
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
  fs.writeFileSync(script, [
    ...["runtime", "base", "a", "lib/b", "c"].map((m) => `(load (compile-file "${path.join(dir, m + ".lisp")}"))`),
    `(format t "~%RESULT ~s~%" (list ${forms.join(" ")}))`,
  ].join("\n"));
  const proc = Bun.spawn([SBCL, "--script", script], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(out.split("\n").find((l) => l.startsWith("RESULT")), err + out.slice(-2000)).toBe("RESULT (24 7 5 25 T NIL 6 7 NIL 2)");
  expect(code).toBe(0);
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
  expect(refused((m) => { m.modules[0]!.id = "base"; })).toBe("manifest: module base is written to base.lisp, which is the file of Base");
  expect(refused((m) => { m.modules[0]!.id = "Runtime"; })).toBe("manifest: module Runtime is written to Runtime.lisp, which is the file of the runtime");
  expect(refused((m) => { m.modules[2]!.id = "A"; })).toBe("manifest: module A is written to A.lisp, which is the file of module a");
  // a file of the image as a directory of another
  expect(refused((m) => { m.modules[2]!.id = "a.lisp/c"; })).toBe("manifest: the file of module a.lisp/c is under a.lisp, which is a file of module a");
  expect(refused((m) => { m.modules[2]!.id = "A.map.json/c"; })).toBe("manifest: the file of module A.map.json/c is under a.map.json, which is a file of module a");
  expect(refused((m) => { m.modules[0]!.id = "runtime.lisp/a"; })).toBe("manifest: the file of module runtime.lisp/a is under runtime.lisp, which is a file of the runtime");
  expect(refused((m) => { m.base.file = "c.lisp/base.lisp"; })).toBe("manifest: the file of Base is under c.lisp, which is a file of module c");
  expect(refused((m) => { m.base.file = "../base.lisp"; })).toBe("manifest: base.file ../base.lisp: a file name under the output directory that ends in .lisp");
});

test("--image takes no option of the emission of one module", () => {
  const r = run("--image", path.join(FIX, "image.json"), path.join(dir, "x"), "--iface", path.join(dir, "ifaces"));
  expect(r.code).toBe(1);
  expect(r.err).toContain("an image is emitted without --iface");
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
  expect(c.source).toBe(path.join(FIX, "c.bend"));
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
