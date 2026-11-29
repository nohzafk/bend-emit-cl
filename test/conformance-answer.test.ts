import { expect, test } from "bun:test";
import { compareAnswer, decideAnswer, NOT_ASKED } from "./conformance-answer";

const noRetry = async () => {
  throw new Error("unexpected retry");
};
const noWitness = async () => {
  throw new Error("unexpected witness");
};
const missingWitness = async () => ({ answer: null, why: "no output" });

const nonScalar = "('\\u{110000}', 7)";
const replacement = "('\\u{fffd}', 7)";
const timeout = "<lisp: timeout>";
const cap = '<lisp: "a Nat past the largest immediate 2^48-1">';

test("a case skipped after the wait cap is not run", async () => {
  for (const reference of [null, "7"]) {
    expect((await decideAnswer(reference, NOT_ASKED, noRetry, noWitness)).kind).toBe("not-run");
  }
  expect((await decideAnswer(NOT_ASKED, timeout, noRetry, noWitness)).kind).toBe("not-run");
  const skippedWitness = async () => ({ answer: NOT_ASKED, why: "" });
  expect((await decideAnswer(null, timeout, noRetry, skippedWitness)).kind).toBe("not-run");
});

test("D1 character holes cannot hide changes elsewhere or unrelated errors", async () => {
  for (const actual of ["('\\u{fffd}', 8)", '<lisp: "unrelated type error">']) {
    expect(compareAnswer(nonScalar, actual)).toBe("diff");
    expect((await decideAnswer(nonScalar, actual, noRetry, noWitness)).kind).toBe("diff");
  }
  expect(compareAnswer(nonScalar, nonScalar)).toBe("equal");
  expect(compareAnswer(nonScalar, replacement)).toBe("not-character");
  expect(compareAnswer(nonScalar, '<lisp: "The value 1114112 is not of type (MOD 1114112)">')).toBe("not-character");
  // another code that is no character is another value; so is the refusal of another code
  expect(compareAnswer("('\\u{d800}', 7)", "('\\u{d801}', 7)")).toBe("diff");
  expect(compareAnswer("('\\u{d800}', 7)", '<lisp: "The value 4294967295 is not of type (MOD 1114112)">')).toBe("diff");
  expect(compareAnswer("('\\u{d800}', 7)", '<lisp: "The value 55296 is not of type (MOD 1114112)">')).toBe("not-character");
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

test("D2 the reference has a value: a Lisp limit fails, after one retry of a timeout", async () => {
  const calls: string[] = [];
  const retry = (answer: string) => async () => {
    calls.push("retry");
    return answer;
  };
  expect((await decideAnswer("7n", timeout, retry("7n"), noWitness)).kind).toBe("equal");
  expect(calls).toEqual(["retry"]);
  const lost = await decideAnswer("7n", timeout, retry(timeout), noWitness);
  expect([lost.kind, lost.limit]).toEqual(["lost", "timeout"]);
  expect(calls).toEqual(["retry", "retry"]);
  expect((await decideAnswer("7n", cap, noRetry, noWitness)).kind).toBe("lost");
  expect((await decideAnswer("7n", "8n", noRetry, noWitness)).kind).toBe("diff");
});

test("D3 the reference has no value: the case is asked alone", async () => {
  // an error that is no limit fails without asking
  expect((await decideAnswer(null, '<lisp: "unrelated type error">', noRetry, noWitness)).kind).toBe("blind");
  const answers = (answer: string) => async () => ({ answer, why: "" });
  const equal = await decideAnswer(null, "7n", noRetry, answers("7n"));
  expect([equal.kind, equal.reference, equal.usedWitness]).toEqual(["equal", "7n", true]);
  expect((await decideAnswer(null, "8n", noRetry, answers("7n"))).kind).toBe("diff");
  expect((await decideAnswer(null, timeout, async () => "7n", answers("7n"))).kind).toBe("equal");
  expect((await decideAnswer(null, cap, noRetry, answers("7n"))).kind).toBe("lost");
  expect((await decideAnswer(null, "7n", noRetry, missingWitness)).kind).toBe("not-run");
  const limit = await decideAnswer(null, cap, noRetry, missingWitness);
  expect([limit.kind, limit.limit]).toEqual(["limit", "cap"]);
  const unbuilt = async () => ({ answer: null, built: false, why: "an arity over 247" });
  expect((await decideAnswer(null, cap, noRetry, unbuilt)).kind).toBe("unbuilt");
});
