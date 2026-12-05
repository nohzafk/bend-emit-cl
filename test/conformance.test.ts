import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tool = join(import.meta.dir, "conformance.ts");

async function conform(core: string, imports: Record<string, string> = {}, extraArgs: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "conform-results-"));
  try {
    const file = join(dir, "core.bend");
    writeFileSync(file, core);
    for (const [name, src] of Object.entries(imports)) writeFileSync(join(dir, name), src);
    const p = Bun.spawn([process.execPath, tool, file, "--no-record", "--cases", "1", ...extraArgs], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an F32 operation in a result with no F32 is computed by the reference", async () => {
  const { out, err, code } = await conform(["import Base", "import ./data.bend as D", "def witness() -> D.WitnessData:", "  D.WitnessFlag{F32.is_eq(U32.to_f32(65), F32.neg(1.0))}", "def text() -> String:", '  "F32.is_eq(65, 1)"'].join("\n") + "\n", {
    "data.bend": "import Base\ntype WitnessData is Data:\n  WitnessFlag{flag: Bool}\n",
  });
  expect(err).toBe("");
  expect(out).toContain("equal: 2 cases, byte for byte");
  expect(out).toContain("2 cases, 2 equal, 0 differ, 0 not run, 0 limit, 0 not a character");
  expect(code).toBe(0);
}, 60_000);

test("only differing answers with non-scalar character escapes get their own class", async () => {
  const { out, err, code } = await conform(["import Base", "def invalid() -> Char:", "  Chr{1114112}", "def surrogate() -> Char:", "  Chr{55296}", "def control() -> Char:", "  Chr{127}"].join("\n") + "\n");
  expect(err).toBe("");
  expect(out).toContain("NOT A CHARACTER invalid: 1/1 cases");
  expect(out).toContain("3 cases, 2 equal, 0 differ, 0 not run, 0 limit, 1 not a character");
  expect(code).toBe(0);
}, 60_000);

test("native F32 printing rounds the shortest ties to even", async () => {
  const { out, err, code } = await conform(["import Base", "def ties() -> List<&2, F32>:", "  [3331210.25, F32.neg(3331210.25), 3331210.75, F32.neg(3331210.75), 0.1]"].join("\n") + "\n");
  expect(err).toBe("");
  expect(out).toContain("1 cases, 1 equal, 0 differ, 0 not run, 0 limit, 0 not a character");
  expect(code).toBe(0);
}, 60_000);

test("--arena emits with arenas and enables *arena-check* during conformance", async () => {
  const { out, err, code } = await conform(["import Base", "type Box is Data:", "  Box{s: String, n: Nat}", "def build(n: Nat, s: String) -> Box:", '  Box{String.append(s, "!"), (n + 1n : Nat)}'].join("\n") + "\n", {}, ["--arena"]);
  expect(err).toBe("");
  expect(out).toContain("1 cases, 1 equal, 0 differ, 0 not run, 0 limit, 0 not a character");
  expect(code).toBe(0);
}, 60_000);
