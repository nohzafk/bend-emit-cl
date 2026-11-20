import { expect, test } from "bun:test";
import { CUR, VAL, plain, prod, repEq, suffix, twinId, width } from "../src/pass/sig.ts";
import type { Sig } from "../src/pass/sig.ts";

const pair = (...parts: Parameters<typeof prod>[1][]) => prod("pair", ...parts);

test("sig: the suffix is the one the text passes give", () => {
  const s = (params: Sig["params"], ret: Sig["ret"] = VAL): string => suffix({ params, ret });
  expect(suffix(plain(3))).toBe("");
  expect(twinId("m/f", plain(2))).toBe("m/f");
  expect(s([pair(VAL, VAL)])).toBe("$s0");
  expect(s([VAL, pair(VAL, VAL), VAL, pair(VAL, VAL)], pair(VAL, VAL))).toBe("$s1_3$mv");
  // past one level: the paths of the deepest components taken apart
  expect(s([VAL, pair(VAL, pair(VAL, VAL))])).toBe("$s1s");
  expect(s([VAL, VAL, pair(pair(VAL, VAL), VAL)], pair(pair(VAL, VAL), VAL))).toBe("$s2f$mvf");
  expect(s([pair(pair(VAL, VAL), pair(VAL, VAL))])).toBe("$s0fxs");
  // a record's fields are r0, r1, ...
  expect(s([], pair(prod("m/R", VAL, VAL), VAL))).toBe("$mvf");
  expect(s([], prod("m/B", prod("m/R", VAL, VAL), VAL))).toBe("$mvr0");
  expect(s([prod("m/Q", pair(VAL, VAL), pair(VAL, VAL), pair(VAL, VAL), pair(VAL, VAL))], pair(VAL, VAL))).toBe("$s0r0xr1xr2xr3$mv");
  // cursors, after the products
  expect(s([VAL, CUR])).toBe("$cur1");
  expect(s([CUR, VAL, CUR], pair(VAL, VAL))).toBe("$mv$cur0_2");
  expect(twinId("m/dfas", { params: [VAL, VAL, VAL, VAL, pair(VAL, VAL), CUR], ret: { k: "suffix", of: 5 } })).toBe("m/dfas$s4$cur5");
});

test("sig: equal signatures, and how many values a representation is", () => {
  expect(repEq(pair(VAL, pair(VAL, CUR)), pair(VAL, pair(VAL, CUR)))).toBe(true);
  expect(repEq(pair(VAL, VAL), prod("m/R", VAL, VAL))).toBe(false);
  expect(repEq(pair(VAL, VAL), pair(VAL, CUR))).toBe(false);
  expect(repEq({ k: "suffix", of: 1 }, { k: "suffix", of: 2 })).toBe(false);
  expect(width(VAL)).toBe(1);
  expect(width(CUR)).toBe(3);
  expect(width(pair(VAL, pair(VAL, CUR)))).toBe(5);
  expect(width({ k: "suffix", of: 0 })).toBe(1);
});
