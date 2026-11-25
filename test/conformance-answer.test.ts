import { expect, test } from "bun:test";
import { compareAnswer, decideAnswer } from "./conformance-answer";

const noRetry = async () => { throw new Error("unexpected retry"); };
const noWitness = async () => { throw new Error("unexpected witness"); };
const missingWitness = async (actual: string) => ({ answer: null, actual, why: "no output" });

const nonScalar = "('\\u{110000}', 7)";
const replacement = "('\\u{fffd}', 7)";

test("D1 character holes cannot hide changes elsewhere or unrelated errors", async () => {
  for (const actual of ["('\\u{fffd}', 8)", '<lisp: "unrelated type error">']) {
    expect(compareAnswer(nonScalar, actual)).toBe("diff");
    expect((await decideAnswer(nonScalar, actual, false, noRetry, noWitness)).kind).toBe("diff");
  }
  expect(compareAnswer(nonScalar, nonScalar)).toBe("equal");
  expect(compareAnswer(nonScalar, replacement)).toBe("not-character");
  expect(compareAnswer(nonScalar, '<lisp: "The value 1114112 is not of type (MOD 1114112)">')).toBe("not-character");
});

test("D1 each string hole consumes exactly one character or escape", () => {
  const bend = '"left\\u{d800}middle\\u{110000}right"';
  for (const actual of ['"left🙂middle\\u{fffd}right"', '"leftxmiddleyright"']) {
    expect(compareAnswer(bend, actual)).toBe("not-character");
  }
  for (const actual of ['"leftmiddleYright"', '"leftxxmiddleYright"', '"leftxmiddlyYright"']) {
    expect(compareAnswer(bend, actual)).toBe("diff");
  }
  expect(compareAnswer('"\\\u{d800}"', '"x"')).toBe("diff");
});

const partial = 'Probe{F32.is_eq(F32.neg(1.0), F32.convert(")")), 7n}';

test("D2 a missing witness cannot hide a computed-field difference", async () => {
  const actual = "Probe{False{}, 8n}";
  expect(compareAnswer(partial, actual, true)).toBe("diff");
  expect((await decideAnswer(partial, actual, false, noRetry, missingWitness)).kind).toBe("diff");
  const answers = async () => ({ answer: actual, actual, why: "" });
  expect((await decideAnswer(partial, actual, false, noRetry, answers)).kind).toBe("equal");
});

test("D2 an unreduced application matches one whole term", async () => {
  const actual = "Probe{False{}, 7n}";
  expect(compareAnswer(partial, actual, true)).toBe("not-run");
  expect((await decideAnswer(partial, actual, false, noRetry, missingWitness)).kind).toBe("not-run");
  // The witness’s alternative F32 spelling belongs to its answer, not Bend’s partial one.
  const missingWithAlt = async () => ({ answer: null, actual: "Probe{False{}, 8n}", why: "no output" });
  expect((await decideAnswer(partial, actual, false, noRetry, missingWithAlt)).kind).toBe("not-run");
  expect(compareAnswer(partial, "Probe{False{}, False{}, 7n}", true)).toBe("diff");
  expect(compareAnswer(partial, "Probe{, 7n}", true)).toBe("diff");
});

test("D3 retry before calling the witness if Bend already answered", async () => {
  const timeout = "<lisp: timeout>";
  const calls: string[] = [];
  const retry = async (usesWitness: boolean) => {
    expect(usesWitness).toBe(false);
    calls.push("retry");
    return "7n";
  };
  expect((await decideAnswer("7n", timeout, false, retry, noWitness)).kind).toBe("equal");
  expect(calls).toEqual(["retry"]);
  const stillTimesOut = async () => { calls.push("retry"); return timeout; };
  const witness = async (actual: string) => { calls.push("witness"); return missingWitness(actual); };
  expect((await decideAnswer("7n", timeout, false, stillTimesOut, witness)).kind).toBe("limit");
  expect(calls).toEqual(["retry", "retry", "witness"]);
});
