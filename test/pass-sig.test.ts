import { expect, test } from "bun:test";
import { CUR, VAL, plain, prod, repEq, sigEq, suffix, twinId, width } from "../src/pass/sig.ts";
import type { Sig } from "../src/pass/sig.ts";

const pair = (...parts: Parameters<typeof prod>[1][]) => prod("pair", ...parts);

test("sig: the suffix, one for each signature", () => {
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
  // cursors: whole parameters, then the result
  expect(s([VAL, CUR])).toBe("$cur1");
  expect(s([CUR, pair(VAL, VAL)], pair(VAL, VAL))).toBe("$s1$cur0$mv");
  expect(s([CUR, VAL, CUR], { k: "suffix", of: 2 })).toBe("$cur0_2$suf2");
  expect(s([CUR], CUR)).toBe("$cur0$rc");
  // a cursor inside a product is in the product's paths
  expect(s([pair(VAL, CUR)])).toBe("$s0sc");
  expect(s([pair(VAL, pair(CUR, VAL))])).toBe("$s0sxsfc");
  // no two of these signatures have one suffix
  const all: Sig[] = [
    [[pair(VAL, VAL)], VAL], [[pair(VAL, CUR)], VAL], [[pair(CUR, VAL)], VAL], [[pair(VAL, pair(VAL, VAL))], VAL], [[pair(VAL, pair(VAL, CUR))], VAL],
    [[CUR], VAL], [[CUR], CUR], [[CUR], { k: "suffix", of: 0 }], [[CUR], pair(VAL, VAL)], [[CUR], pair(VAL, CUR)], [[VAL], pair(VAL, VAL)], [[VAL], pair(pair(VAL, VAL), VAL)],
  ].map(([params, ret]) => ({ params, ret }) as Sig);
  expect(new Set(all.map(suffix)).size).toBe(all.length);
  for (const a of all) for (const b of all) expect(sigEq(a, b)).toBe(a === b);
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
