import "./setup-env.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { describe as describeBend } from "../src/emit-cl.ts";

// Which parameters of the public functions of fixtures/sizes.bend describe() marks as sizes,
// by function: the names of the parameters.
let sizes: Record<string, string[]> = {};

beforeAll(async () => {
  const desc = await describeBend(path.join(import.meta.dir, "fixtures", "sizes.bend"));
  sizes = Object.fromEntries(desc.fns.map((f) => [f.pub, f.params.filter((p) => p.size).map((p) => p.name)]));
});

describe("a U32 parameter that is a size", () => {
  test("U32.to_nat of it, passed to a parameter that counts, makes it one", () => {
    expect(sizes.direct).toEqual(["k"]);
  });
  test("arithmetic on the U32 before U32.to_nat", () => {
    expect(sizes.shifted).toEqual(["k"]);
    expect(sizes.named).toEqual(["k"]);
  });
  test("arithmetic on the Nat after U32.to_nat; a value beside it is not a size", () => {
    expect(sizes.scaled).toEqual(["w"]);
  });
  test("every U32 in the arithmetic is a size", () => {
    expect(sizes.both).toEqual(["a", "b"]);
  });
  test("handed on, itself or under arithmetic, to a size", () => {
    expect(sizes.handed).toEqual(["k"]);
    expect(sizes.handed_sum).toEqual(["k"]);
  });
  test("a chain of lets that each use the one before twice is described at once", () => {
    expect(sizes.chained).toEqual(["k"]);
  });
  test("handed on through a second def", () => {
    expect(sizes.through).toEqual(["k"]);
    expect(sizes.ping).toEqual(["k"]);
    expect(sizes.pong).toEqual(["k"]);
  });
  test("only compared, only stored: not a size", () => {
    expect(sizes.compared).toEqual([]);
    expect(sizes.stored).toEqual([]);
  });
  test("the result of U32.to_nat used as a value, not as a count: not a size", () => {
    expect(sizes.spend).toEqual([]);
    expect(sizes.as_value).toEqual([]);
    expect(sizes.passes).toEqual([]);
  });
  test("a flow the syntax does not show: not a size", () => {
    expect(sizes.opaque).toEqual([]);
  });
});
