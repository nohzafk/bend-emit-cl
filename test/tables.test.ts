import { defBody, hasDef } from "./def-text.ts";
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";

// pass/tables.ts: a binary-search tree of defs over a U32 is a table its root searches. The fixture's trees are
// emitted with the pass and without it (BEND_EMIT_TABLES=0), and the two agree on every key the test can afford.
const ROOT = path.resolve(import.meta.dir, "..");
const CLI = path.join(ROOT, "src/emit-cl.ts");
const FIX = path.join(import.meta.dir, "fixtures");
const SBCL = process.env.SBCL && fs.existsSync(process.env.SBCL) ? process.env.SBCL : (Bun.which("sbcl") ?? "sbcl");

let tmp = "";
let on = "";
let off = "";
let image = "";

beforeAll(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-tables-")));
  for (const [sub, pass] of [
    ["on", "1"],
    ["off", "0"],
  ] as const) {
    const was = process.env.BEND_EMIT_TABLES;
    process.env.BEND_EMIT_TABLES = pass;
    try {
      const { lispPath } = await emitCl(path.join(FIX, "tables.bend"), path.join(tmp, sub), `bend.tables-${sub}`);
      if (sub === "on") on = lispPath;
      else off = lispPath;
    } finally {
      if (was === undefined) delete process.env.BEND_EMIT_TABLES;
      else process.env.BEND_EMIT_TABLES = was;
    }
  }
  const manifest = {
    runtime: "bend.runtime",
    base: { package: "bend.base", file: "base.lisp" },
    modules: [
      { id: "tables", package: "bend.tables", source: path.join(FIX, "tables.bend"), importOnly: true },
      { id: "user", package: "bend.user", source: path.join(FIX, "tables-user.bend") },
    ],
  };
  fs.writeFileSync(path.join(tmp, "image.json"), JSON.stringify(manifest));
  image = path.join(tmp, "image");
  const r = Bun.spawnSync([process.execPath, CLI, "--image", path.join(tmp, "image.json"), image]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
});

afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function sbcl(files: string[], form: string): Promise<string> {
  const script = path.join(tmp, "run.lisp");
  fs.writeFileSync(script, [...files.map((f) => `(load (compile-file ${JSON.stringify(f)} :output-file ${JSON.stringify(path.join(tmp, path.basename(path.dirname(f)) + "-" + path.basename(f, ".lisp") + ".fasl"))}))`), form].join("\n"));
  const proc = Bun.spawn([SBCL, "--script", script], { stdout: "pipe", stderr: "pipe", timeout: 120_000 });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const line = out.split("\n").find((l) => l.startsWith("RESULT"));
  if (code !== 0 || line === undefined) throw new Error(err.slice(-2000) + out.slice(-2000));
  return line;
}

// the keys: every one from 0 to 4095, which holds every bound of the fixture's trees, and the largest U32s
const KEYS = "(append (loop for c below 4096 collect c) (list 65535 65536 2147483647 2147483648 4294967294 4294967295))";
// two values the same: the packages differ, so a struct is compared by its type's name and its slots
const SAME = `(defun same (a b) (cond ((and (consp a) (consp b)) (and (same (car a) (car b)) (same (cdr a) (cdr b)))) ((and (typep a 'structure-object) (typep b 'structure-object)) (let ((slots (lambda (x) (mapcar (lambda (s) (slot-value x (sb-mop:slot-definition-name s))) (sb-mop:class-slots (class-of x)))))) (and (string= (symbol-name (type-of a)) (symbol-name (type-of b))) (every #'same (funcall slots a) (funcall slots b))))) (t (equal a b))))`;
// the number of keys at which two functions of one U32 differ, and how many keys there are, for each pair
const differ = (pairs: [string, string][]) => `${SAME} (let ((keys ${KEYS})) (format t "~%RESULT ~s~%" (list ${pairs.map(([a, b]) => `(count-if-not (lambda (c) (same (${a} c) (${b} c))) keys)`).join(" ")} (length keys))))`;
// the same for the function of two U32s, b and a, each from 0 to 255
const differ2 = (a: string, b: string) => `${SAME} (format t "~%RESULT ~s~%" (loop for x below 256 sum (loop for y below 256 count (not (same (${a} x y) (${b} x y))))))`;

test("a root is a search of its tables, and the family whose node changes the key stays as it is", () => {
  const lisp = fs.readFileSync(on, "utf8");
  for (const [root, key] of [
    ["$cat", "_c_0"],
    ["$fo", "_c_0"],
    ["$mb", "_c_0"],
    ["$cmb", "_a_0"],
    ["$cm", "_b_0"],
  ]) {
    const body = defBody(lisp, root!);
    expect(body, root).toContain("tree-lo");
    expect(body, root).not.toMatch(new RegExp(`\\(\\${root}_n\\d+ \\(< ${key} `));
  }
  // constant leaves are read from a vector of constants; leaves that read the key stay code
  expect(defBody(lisp, "$cat")).toMatch(/\(aref \*\*consts-[0-9a-f]{16}\*\* /);
  expect(defBody(lisp, "$fo")).toContain("($alt _c_0 5)");
  // a leaf that goes on with a tree on the other key stays a call
  expect(defBody(lisp, "$cm")).toContain("($cmb _a_0)");
  expect(defBody(lisp, "$cm")).toMatch(/\(\$cmb_n2 \(< _a_0 77\) _a_0\)/);
  expect(defBody(lisp, "$nr")).toContain("($nr_n1 ");
  expect(defBody(lisp, "$nr")).not.toContain("tree-lo");
  // each node def is still there: it is a public entry of the module
  expect(hasDef(lisp, "$cat_n0")).toBe(true);
  for (const l of lisp.split("\n")) expect(l.length).toBeLessThan(2000);
});

test("with the pass and without it, the trees agree on every key", async () => {
  const pairs = ["cat", "fo", "mb", "cmb", "nr"].map((f) => [`bend.tables-on:${f}`, `bend.tables-off:${f}`] as [string, string]);
  expect(await sbcl([on, off], differ(pairs))).toBe("RESULT (0 0 0 0 0 4102)");
  expect(await sbcl([on, off], differ2("bend.tables-on:cm", "bend.tables-off:cm"))).toBe("RESULT 0");
}, 120_000);

test("in an importOnly module the node defs of a table are gone, but those a leaf still calls", async () => {
  const lisp = fs.readFileSync(path.join(image, "tables.lisp"), "utf8");
  for (const gone of ["$cat_n0", "$fo_n0", "$mb_n0", "$cm_n0", "$cmb_n3", "$cmb_n7"]) expect(hasDef(lisp, gone), gone).toBe(false);
  // cm's leaves call cmb_n2 and cm_n1 with a comparison on the other key; nr is no table
  for (const kept of ["$cmb", "$cmb_n2", "$cm_n1", "$nr_n0", "$nr_n1"]) expect(hasDef(lisp, kept), kept).toBe(true);
  const files = ["runtime", "base", "tables", "user"].map((m) => path.join(image, m + ".lisp"));
  const pairs = [
    ["kind", "cat"],
    ["folds", "fo"],
    ["maybe", "mb"],
    ["kept", "nr"],
  ].map(([u, t]) => [`bend.user:${u}`, `bend.tables-off:${t}`] as [string, string]);
  expect(await sbcl([...files, off], differ(pairs))).toBe("RESULT (0 0 0 0 4102)");
  expect(await sbcl([...files, off], differ2("bend.user:both", "bend.tables-off:cm"))).toBe("RESULT 0");
}, 120_000);
