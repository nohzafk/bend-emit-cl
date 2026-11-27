import "./setup-env.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { describe as describeBend } from "../src/emit-cl.ts";

// The marked fields of the parameters of the public functions of fixtures/paths.bend, by function:
// "<param>.<constructor>.<field index>" with the kind, for a path of one step; "a>b" for more.
let marks: Record<string, string[]> = {};

beforeAll(async () => {
  const desc = await describeBend(path.join(import.meta.dir, "fixtures", "paths.bend"));
  marks = Object.fromEntries(
    desc.fns.map((f) => [
      f.pub,
      f.params.flatMap((p) => (p.marks ?? []).map((m) => `${m.kind} ${p.name}.${m.path.map((s) => `${s.c.split(".").at(-1)}.${s.f}`).join(">")}`)).sort(),
    ]),
  );
});

describe("a count or a size that is a field of a parameter", () => {
  test("a tuple field that is a size", () => {
    expect(marks.tup!.some((m) => m.startsWith("size p.") && m.endsWith(".1"))).toBe(true);
    expect(marks.tup!.length).toBe(1);
  });
  test("a record field that is a size", () => {
    expect(marks.rec).toEqual(["size c.Cfg.0"]);
  });
  test("a Nat field that counts, matched or handed on", () => {
    expect(marks.cnt).toEqual(["counts c.Cfg.1"]);
    expect(marks.hand).toEqual(["counts c.Cfg.1"]);
  });
  test("a record handed on whole to a def that takes it apart: its marks carry over", () => {
    expect(marks.outer).toEqual(marks.rec);
  });
  test("a record in a tuple field handed on: the marks are two steps down", () => {
    expect(marks.nest!.length).toBe(1);
    expect(marks.nest![0]).toMatch(/^size x\.\w+\.0>Cfg\.0$/);
  });
  test("a field of one constructor of a type with several", () => {
    expect(marks.area).toEqual(["size s.Box.0"]);
  });
  test("not marked: a field only compared", () => {
    expect(marks.cmp).toEqual([]);
  });
  test("not marked: a field of a list element", () => {
    expect(marks.elem).toEqual([]);
  });
  test("not marked: a record handed to a def that does not take it apart", () => {
    expect(marks.keep).toEqual([]);
    expect(marks.pass).toEqual([]);
  });
});
