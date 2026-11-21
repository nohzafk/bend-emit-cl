import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { byModule, byPass, byReason, parseLine, readReports, reasonOf } from "../bench/score-passes";

const tree = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "score-passes-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
};

const A =
  [
    "eager Nat.divmod.go [$nat_divmod_go]: declined: parameter r is held as one that may hold a thunk: the analysis met a thunk for it at a call in Nat.divmod.go before it settled",
    "eager u32.width [$hub_0x632652e3c1c0183f12728faf3870bb68_bytes_u32_width]: declined: parameter n is held as one that may hold a thunk: the analysis met a thunk for it at a call in u32.width before it settled",
    "pairs last_of [$last_of]: declined: parameter h: no call passes it a record made at the call",
    "pairs go [$go]: applied",
    "pick f [$f]: applied, its call of Bool.pick is an if",
  ].join("\n") + "\n";
const B = "pairs x [$x]: declined: parameter p: it is used whole, in the Lisp form bend.base::make-bend-some\n";

test("a report line is read as its pass and its outcome", () => {
  expect(parseLine("m", "pick f [$f]: applied, its call of Bool.pick is an if")).toEqual({ module: "m", pass: "pick", applied: true, reason: "" });
  expect(parseLine("m", "pairs go [$go]: applied")).toEqual({ module: "m", pass: "pairs", applied: true, reason: "" });
  expect(parseLine("m", "fwd f [$f]: declined: no room")).toEqual({ module: "m", pass: "fwd", applied: false, reason: "no room" });
  expect(parseLine("m", "wrote /tmp/x.lisp (3 exported symbols)")).toBeNull();
  expect(parseLine("m", "pairs go [$go]: appliedly")).toBeNull();
});

test("an applied line whose detail says declined stays applied", () => {
  expect(parseLine("m", "build f [$f]: applied, parameter s: declined: is not in it")!.applied).toBe(true);
});

test("the names in a condition are replaced", () => {
  expect(reasonOf("parameter r is held as one that may hold a thunk: the analysis met a thunk for it at a call in Nat.divmod.go before it settled")).toBe(
    "parameter _ is held as one that may hold a thunk: the analysis met a thunk for it at a call in Nat.divmod.go before it settled",
  );
  expect(reasonOf("parameter h: it is used whole, passed to encode_asst")).toBe("parameter _: it is used whole, passed to _");
  const plain = "the string it steps through is not a parameter of its loop that never holds a thunk";
  expect(reasonOf(plain)).toBe(plain);
});

test("the three tables count the same lines", () => {
  const dir = tree({ "turn/loop.report": A, "base.report": B, "notes.txt": "not read" });
  const lines = readReports(dir);
  expect(byPass(lines)).toEqual([
    ["eager", "0", "2"],
    ["pairs", "1", "2"],
    ["pick", "1", "0"],
    ["TOTAL", "2", "4"],
  ]);
  expect(byModule(lines)).toEqual([
    ["base", "pairs", "0", "1"],
    ["turn/loop", "eager", "0", "2"],
    ["turn/loop", "pairs", "1", "1"],
    ["turn/loop", "pick", "1", "0"],
  ]);
  expect(byReason(lines)).toEqual([
    ["eager", "1", "parameter _ is held as one that may hold a thunk: the analysis met a thunk for it at a call in Nat.divmod.go before it settled"],
    ["eager", "1", "parameter _ is held as one that may hold a thunk: the analysis met a thunk for it at a call in u32.width before it settled"],
    ["pairs", "1", "parameter _: it is used whole, in the Lisp form _"],
    ["pairs", "1", "parameter _: no call passes it a record made at the call"],
  ]);
  fs.rmSync(dir, { recursive: true });
});

test("a line that is not a report line is refused, with its place", () => {
  const dir = tree({ "a.report": "pairs go [$go]: applied\nwrote something\n" });
  expect(() => readReports(dir)).toThrow(/a\.report:2: not a report line/);
  fs.rmSync(dir, { recursive: true });
});
