import "./setup-env.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { describe as describeBend } from "../src/emit-cl.ts";

// Which parameters of the public functions of fixtures/counts.bend describe() marks as
// counting rounds, by function: the names of the parameters.
let counting: Record<string, string[]> = {};

beforeAll(async () => {
  const desc = await describeBend(path.join(import.meta.dir, "fixtures", "counts.bend"));
  counting = Object.fromEntries(desc.fns.map((f) => [f.pub, f.params.filter((p) => p.counts).map((p) => p.name)]));
});

describe("a Nat parameter that counts rounds", () => {
  test("recursion on the predecessor counts", () => {
    expect(counting.direct).toEqual(["n"]);
    expect(counting.twos).toEqual(["n"]);
  });
  test("a parameter handed on as it is to one that counts, counts; the other does not", () => {
    expect(counting.start).toEqual(["n"]);
  });
  test("the predecessor passed to a parameter that counts by being handed on, counts", () => {
    expect(counting.outer).toEqual(["n"]);
  });
  test("recursion through a second def counts in both", () => {
    expect(counting.ev).toEqual(["n"]);
    expect(counting.od).toEqual(["n"]);
  });
  test("self calls inside the arguments of Bool.pick count", () => {
    expect(counting.walk).toEqual(["n"]);
  });
  test("a let that names the predecessor counts", () => {
    expect(counting.named).toEqual(["n"]);
  });
  test("the predecessor passed to a parameter that does not count does not count", () => {
    expect(counting.passes).toEqual([]);
    expect(counting.hop).toEqual([]);
    expect(counting.spend).toEqual([]);
  });
  test("a Nat used only in arithmetic does not count", () => {
    expect(counting.arith).toEqual([]);
  });
  test("a call on the parameter itself does not count", () => {
    expect(counting.same).toEqual([]);
    expect(counting.swap).toEqual([]);
  });
  test("a successor case without a zero case does not count", () => {
    expect(counting.nozero).toEqual([]);
  });
  test("a call on an expression over the predecessor does not count", () => {
    expect(counting.regrow).toEqual([]);
    expect(counting.regrow2).toEqual([]);
  });
  test("a match without a zero case and a successor case does not count; nor does a U32", () => {
    expect(counting.lone).toEqual([]);
    expect(counting.down).toEqual([]);
  });
});
