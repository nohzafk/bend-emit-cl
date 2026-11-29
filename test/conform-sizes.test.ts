import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const VARIANTS = path.join(ROOT, ".variants");

// The U32 arguments the comparison draws for each function of the core: a bend that only keeps
// the driver it was given (each U32 argument is written U32.xor(<value>, z)).
async function drawn(core: string) {
  fs.mkdirSync(VARIANTS, { recursive: true });
  const dir = fs.mkdtempSync(path.join(VARIANTS, "sizes-"));
  try {
    const file = path.join(dir, "sizes.bend");
    const bend = path.join(dir, "scripted-bend");
    const log = path.join(dir, "drivers");
    fs.writeFileSync(file, `import Base\n\n${core}`);
    fs.writeFileSync(
      bend,
      `#!${process.execPath}\n` +
        String.raw`
import * as fs from "node:fs";
const [, , file, flag, bin] = process.argv;
if (flag !== "-o") process.exit(1);
fs.appendFileSync(process.env.CASE_LOG, fs.readFileSync(file, "utf8"));
fs.writeFileSync(bin, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
`,
      { mode: 0o755 },
    );
    const p = Bun.spawn([process.execPath, path.join(ROOT, "test/conformance.ts"), file, "--no-record", "--cases", "60"], {
      env: { ...process.env, BEND: bend, CASE_LOG: log, CONFORM_NATIVE_CASE_SECS: "0.5", CONFORM_LISP_CASE_SECS: "0.5" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (!fs.existsSync(log)) throw new Error(`no driver\n${err}\n${out}`);
    const args = new Map<string, number[]>();
    for (const m of fs.readFileSync(log, "utf8").matchAll(/K\.(\w+)\(U32\.xor\((\d+), z\)\)/g)) args.set(m[1]!, [...(args.get(m[1]!) ?? []), Number(m[2])]);
    return { args, out, log: fs.readFileSync(log, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const core = `def zeros(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (zeros(p) + 1 : U32)

def sized(k: U32) -> U32:
  zeros(U32.to_nat(k))

def plain(k: U32) -> U32:
  (k + 1 : U32)
`;

test("a U32 that is a size is drawn at most 4096, another is not, and the report says which", async () => {
  const { args, out } = await drawn(core);
  expect(args.get("sized")!.length).toBeGreaterThan(20);
  expect(Math.max(...args.get("sized")!)).toBeLessThanOrEqual(4096);
  expect(Math.max(...args.get("plain")!)).toBeGreaterThan(4096);
  expect(out).toContain("sizes, U32 at most 4096: sized(k)");
  expect(out).not.toContain("plain(k)");
}, 25_000);

test("a u32-max line that names the function replaces the cap; the line for every function does not", async () => {
  const named = await drawn(`# conformance: u32-max 2147483648 sized\n\n${core}`);
  expect(Math.max(...named.args.get("sized")!)).toBeGreaterThan(4096);
  expect(named.out).not.toContain("sizes, U32 at most");
  const all = await drawn(`# conformance: u32-max 100000\n\n${core}`);
  expect(Math.max(...all.args.get("sized")!)).toBeLessThanOrEqual(4096);
  expect(Math.max(...all.args.get("plain")!)).toBeLessThanOrEqual(100000);
}, 40_000);

const fieldCore = `type Cfg is Data:
  Cfg{width: U32, rounds: Nat, other: U32}

def zeros(n: Nat) -> U32:
  match n:
    case 0n:
      0
    case 1n+p:
      (zeros(p) + 1 : U32)

def rec(c: Cfg) -> U32:
  Cfg{width, rounds, other} = c
  (zeros(U32.to_nat(width)) + zeros(rounds) : U32)

def tup(p: U32 & U32) -> U32:
  (a, b) = p
  zeros(U32.to_nat(b))
`;

test("a count or a size that is a field is drawn small, the other fields are not, and the report names the fields", async () => {
  const { log, out } = await drawn(fieldCore);
  const rec = [...log.matchAll(/K\.rec\(K\.Cfg\{U32\.xor\((\d+), z\), Nat\.add\((\d+)n, U32\.to_nat\(z\)\), U32\.xor\((\d+), z\)\}\)/g)].map((m) => m.slice(1).map(Number));
  const tup = [...log.matchAll(/K\.tup\(\(U32\.xor\((\d+), z\), U32\.xor\((\d+), z\)\)\)/g)].map((m) => m.slice(1).map(Number));
  expect(rec.length).toBeGreaterThan(20);
  expect(tup.length).toBeGreaterThan(20);
  expect(Math.max(...rec.map((r) => r[0]!))).toBeLessThanOrEqual(4096);
  expect(Math.max(...rec.map((r) => r[1]!))).toBeLessThanOrEqual(12);
  expect(Math.max(...rec.map((r) => r[2]!))).toBeGreaterThan(4096);
  expect(Math.max(...tup.map((r) => r[1]!))).toBeLessThanOrEqual(4096);
  expect(Math.max(...tup.map((r) => r[0]!))).toBeGreaterThan(4096);
  expect(out).toContain("sizes, U32 at most 4096: rec(c.width), tup(p.1)");
  expect(out).toContain("rec(c.rounds)");
  expect(out).not.toContain("c.other");
}, 25_000);
