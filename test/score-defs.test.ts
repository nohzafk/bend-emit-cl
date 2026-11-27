import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byDef, check, countDefun, defOf, defunsOf, readGen } from "../bench/score-defs.ts";
import { sx_parse, type Sx } from "../src/codegen/lisp-forms.ts";

const cli = join(import.meta.dir, "../bench/score-defs.ts");
const LOOP = [
  "(declaim (inline $walk))",
  "(defun $walk ($0 $1)",
  "  (multiple-value-bind ($0 $0_i $0_len) (bstr-span $0)",
  "    (cl:prog (($k nil))",
  "      :loop",
  "      (cond ((>= $0_i $0_len) (cl:return (cons $1 (list 1 2))))",
  "            (t (cl:push (make-tuple 1 (bforce $1)) $k) (cl:psetq $0_i (1+ $0_i)) (cl:go :loop))))))",
  "(defun $walk$s1 ($0 $1)",
  "  (cl:prog () :other",
  "    (cl:return ($walk (bstr-tail $0) (make-bthunk (lambda () ($walk$s1 (bstr-con 1 $0) (bstr-append $0 $0))))))))",
  "(defun walk (s) ($walk s 0))",
  "(defun $walker ($0) (mapcar (lambda (x) ($walker (bstr-slice-tail x 0 1))) ($walk $0 0)))",
  "",
].join("\n");
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "bend-emit-cl-defs-"));
  mkdirSync(join(dir, "kit"), { recursive: true });
  writeFileSync(join(dir, "ORDER"), "kit/a\n\nb\n");
  writeFileSync(join(dir, "kit/a.lisp"), LOOP);
  writeFileSync(join(dir, "b.lisp"), "(defun $walk ($0) $0)\n");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (...args: string[]) => {
  const p = Bun.spawnSync(["bun", cli, ...args]);
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

test("a defun's def is its name up to the second $", () => {
  expect(defOf("$walk")).toBe("$walk");
  expect(defOf("$walk$s1_3$mv")).toBe("$walk");
});

test("the counts of a defun", () => {
  const [, walk, twin] = sx_parse(LOOP) as Sx[][];
  expect(countDefun(walk!)).toEqual({ loop: 1, self: 0, lazyself: 0, span: 1, tail: 0, slice: 0, strnode: 0, cons: 3, make: 1, thunk: 0, lambda: 0, bforce: 1 });
  // a prog without :loop is no loop; the thunk's lambda is not a closure, and what is under it runs later
  expect(countDefun(twin!)).toEqual({ loop: 0, self: 1, lazyself: 1, span: 0, tail: 1, slice: 0, strnode: 2, cons: 0, make: 0, thunk: 1, lambda: 0, bforce: 0 });
});

test("plain loops count the same as their expansion", () => {
  const old = "(defun $go ($0) (cl:prog () :loop (if $0 (cl:progn (cl:psetq $0 ($next $0)) (cl:go :loop)) (cl:return (list $0)))))";
  const plain = "(defun $go ($0) (tail-loop ($0) (if $0 (again ($next $0)) (done (list $0)))))";
  expect(defunsOf("m", plain)).toEqual(defunsOf("m", old));
});

test("cell and buffer loops count the same as their expansions", () => {
  const cell = "(defun $go ($0) (collect-loop ($0) (cl:progn (collect (list $0)) (again ($next $0)))))";
  const cellOld = "(defun $go ($0) (cl:prog (($head nil) ($last nil) ($r nil)) :loop (cl:progn (cl:let (($cell (cons (list $0) nil))) (cl:if $last (cl:setf (cl:cdr $last) $cell) (cl:setq $head $cell)) (cl:setq $last $cell)) (cl:psetq $0 ($next $0)) (cl:go :loop))))";
  const buffer = "(defun $go ($0) (buffer-loop ($0) (cl:progn (put-char $0) (put-string (bstr-tail $0)) (again ($next $0)))))";
  const bufferOld = '(defun $go ($0) (cl:prog (($fb "") ($fp 0)) :loop (cl:progn (multiple-value-setq ($fb $fp) (bfwd-con $fb $fp $0)) (multiple-value-setq ($fb $fp) (bfwd-append $fb $fp (bstr-tail $0))) (cl:psetq $0 ($next $0)) (cl:go :loop))))';
  expect(defunsOf("m", cell)).toEqual(defunsOf("m", cellOld));
  expect(defunsOf("m", buffer)).toEqual(defunsOf("m", bufferOld));
});

test("frame loops count the same as their expansion, including an empty save and site tags", () => {
  const frame = "(defun $go ($0) (frame-loop ($0) $r (if $0 (cl:progn (save 0 ($0)) (again nil)) (cl:progn (save 1 ()) (yield $0))) (resume ($0) (yield ($go $0))) (resume () (yield $r))))";
  const old = "(defun $go ($0) (cl:prog (($k nil) ($r nil)) :loop (if $0 (cl:progn (cl:push $0 $k) (cl:push 0 $k) (cl:psetq $0 nil) (cl:go :loop)) (cl:progn (cl:push 1 $k) (cl:setq $r $0) (cl:go :unwind))) :unwind (cl:when (cl:null $k) (cl:return $r)) (cl:case (cl:pop $k) (0 (let* (($0 (cl:pop $k))) (cl:progn (cl:setq $r ($go $0)) (cl:go :unwind)))) (cl:t (cl:progn (cl:setq $r $r) (cl:go :unwind))))))";
  const empty = "(defun $go () (frame-loop () $r (cl:progn (save ()) (yield nil)) (resume () (yield $r))))";
  expect(defunsOf("m", frame)).toEqual(defunsOf("m", old));
  expect(defunsOf("m", empty)[0]?.counts.cons).toBe(1);
});

test("only the defuns named $..., a def's variants with it", () => {
  const ds = defunsOf("kit/a", LOOP);
  expect(ds.map((d) => d.defun)).toEqual(["$walk", "$walk$s1", "$walker"]);
  expect([...byDef(ds)].map(([k, v]) => [k, v.length])).toEqual([["kit/a\t$walk", 2], ["kit/a\t$walker", 1]]);
  // $walker calls $walk, another def, and itself under a closure
  expect(ds[2]!.counts).toMatchObject({ self: 0, lazyself: 1, lambda: 1, slice: 1 });
});

test("the tables", () => {
  const byDefOut = run(dir);
  expect(byDefOut.code).toBe(0);
  expect(byDefOut.out.trim().split("\n")).toEqual([
    "module\tdef\tvariants\tloop\tself\tlazyself\tspan\ttail\tslice\tstrnode\tcons\tmake\tthunk\tlambda\tbforce",
    "kit/a\t$walk\t2\t0..1\t0..1\t0..1\t0..1\t0..1\t0\t0..2\t0..3\t0..1\t0..1\t0\t0..1",
    "kit/a\t$walker\t1\t0\t0\t1\t0\t0\t1\t0\t0\t0\t0\t1\t0",
    "b\t$walk\t1\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0\t0",
  ]);
  const rows = run(dir, "--defuns").out.trim().split("\n");
  expect(rows.length).toBe(5);
  expect(rows[2]).toBe("kit/a\t$walk$s1\t0\t1\t1\t0\t1\t0\t2\t0\t0\t1\t0\t0");
});

test("--check: every variant, or some: one of them", () => {
  const ds = readGen(dir);
  expect(check(ds, "# kept\n\nkit/a\t$walk\tsome:loop=1 some:span>=1 self<=1 slice=0\nb\t$walk\tloop=0\n")).toEqual([]);
  expect(check(ds, "kit/a\t$walk\tloop=1 some:tail>=2\n")).toEqual([
    "line 1: kit/a $walk: loop=1 fails: $walk$s1 has loop=0",
    "line 1: kit/a $walk: some:tail>=2 fails: $walk has tail=0, $walk$s1 has tail=1",
  ]);
  expect(check(ds, "kit/a\t$gone\tloop=1\nkit/a\t$walk\tloops=1 loop<1\nkit/a $walk\n")).toEqual([
    "line 1: kit/a $gone: no such def",
    "line 2: kit/a $walk: not a condition: loops=1",
    "line 2: kit/a $walk: not a condition: loop<1",
    "line 3: not module, def, conditions: kit/a $walk",
  ]);
  const keep = join(dir, "keep.tsv");
  writeFileSync(keep, "kit/a\t$walk\tsome:span>=1\n");
  expect(run(dir, "--check", keep)).toEqual({ code: 0, out: "", err: "" });
  writeFileSync(keep, "kit/a\t$walk\tspan>=1\n");
  const bad = run(dir, "--check", keep);
  expect(bad.code).toBe(1);
  expect(bad.err).toBe("line 1: kit/a $walk: span>=1 fails: $walk$s1 has span=0\n");
});

test("a call it cannot read: exit 2", () => {
  expect(run().code).toBe(2);
  expect(run(dir, "--check").code).toBe(2);
  expect(run(dir, "--defuns", "x").code).toBe(2);
  expect(run(join(dir, "none")).code).toBe(2);
  expect(run(dir, "--check", join(dir, "none.tsv")).code).toBe(2);
});

test("--check: cur: is every variant that walks by a cursor, and there has to be one", () => {
  const zero = { loop: 0, self: 0, lazyself: 0, span: 0, tail: 0, slice: 0, strnode: 0, cons: 0, make: 0, thunk: 0, lambda: 0, bforce: 0 };
  const d = (defun: string, counts: Partial<typeof zero>) => ({ module: "m", def: "$go", defun, counts: { ...zero, ...counts } });
  // the entry is itself a loop that makes one slice and calls the twin its rounds run in
  const kept = [d("$go", { loop: 1, self: 1, tail: 1 }), d("$go$s1", { self: 1, span: 1 }), d("$go$s1$cur0", { loop: 1 })];
  const line = "m\t$go\tsome:span>=1 cur:loop=1 cur:tail=0 cur:self=0 tail<=1 self<=1\n";
  expect(check(kept, line)).toEqual([]);
  const sliced = [kept[0]!, kept[1]!, d("$go$s1$cur0", { loop: 1, tail: 1 })];
  expect(check(sliced, line)).toEqual(["line 1: m $go: cur:tail=0 fails: $go$s1$cur0 has tail=1"]);
  // what loop: and some: do not tell apart: the entry is a loop too, and another variant makes no slice
  expect(check(sliced, "m\t$go\tsome:tail=0 tail<=1 self<=1\n")).toEqual([]);
  expect(check([kept[0]!, kept[1]!], line)).toEqual([
    "line 1: m $go: cur:loop=1 fails: no variant walks by a cursor",
    "line 1: m $go: cur:tail=0 fails: no variant walks by a cursor",
    "line 1: m $go: cur:self=0 fails: no variant walks by a cursor",
  ]);
});

test("scores equivalent defun and defbend bodies as the same def row", () => {
  const legacy = "(declaim (ftype (function (list) (values list &optional)) $step))\n(defun $step (xs) (list ($step (bforce xs))))";
  const bend = "(bend.rt:defbend ($step :inline) ((xs list)) list (list ($step (bforce xs))))";
  const old = defunsOf("kit/a", legacy);
  expect(old).toHaveLength(1);
  expect(old[0]?.counts).toMatchObject({ self: 1, cons: 1, bforce: 1 });
  expect(defunsOf("kit/a", bend)).toEqual(old);
});
