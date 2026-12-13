import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { stripVTControlCharacters } from "node:util";

const one = `import { test } from "bun:test"; test("one", () => {});`;
const trap = `import { test, expect } from "bun:test";
test("prints a footer", () => {
  const output = " 999 pass\\n 888 fail\\nRan 1887 tests across 999 files. [1.00ms]";
  console.log(output);
  console.error(output);
  expect(process.env.FAIL_UNIT_PROBE).toBeUndefined();
});`;

test("unit shares discover Bun's files and count the actual footers", async () => {
  const variants = join(import.meta.dir, "..", ".variants");
  mkdirSync(variants, { recursive: true });
  const root = mkdtempSync(join(variants, "unit-runner-"));
  try {
    for (const [file, body] of Object.entries({
      ".dot.test.ts": one,
      ".hidden/inside.test.ts": one,
      "node_modules/pkg/module.test.ts": one,
      "nested/mod.test.mts": one,
      "nested/mod2_test.tsx": one,
      "trivial.test.ts": trap,
    })) {
      const to = join(root, "test", file);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, body);
    }
    copyFileSync(join(import.meta.dir, "unit.ts"), join(root, "test", "unit.ts"));
    const run = async (args: string[], fail?: string) => {
      const p = Bun.spawn([process.execPath, ...args], {
        cwd: root,
        // GITHUB_ACTIONS makes Bun wrap each file's header in ::group:: lines the file match below does not read.
        env: { ...process.env, GITHUB_ACTIONS: "", UNIT_JOBS: "2", FAIL_UNIT_PROBE: fail },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code, text: stripVTControlCharacters(out + err) };
    };
    const [standard, shared, failed] = await Promise.all([run(["test", "./test"]), run(["test/unit.ts"]), run(["test/unit.ts"], "1")]);
    const files = (s: string) => [...s.matchAll(/^test\/(.+):$/gm)].map((m) => m[1]).sort();
    expect(files(standard.text)).toEqual([".dot.test.ts", "nested/mod.test.mts", "nested/mod2_test.tsx", "trivial.test.ts"]);
    expect(files(shared.text)).toEqual(files(standard.text));
    expect(shared.text).toContain("unit totals: 4 pass, 0 fail, 4 files");
    expect(shared.code).toBe(0);
    expect(failed.text).toContain("unit totals: 3 pass, 1 fail, 4 files");
    expect(failed.code).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unit totals include errors and files that ran zero tests", async () => {
  const variants = join(import.meta.dir, "..", ".variants");
  mkdirSync(variants, { recursive: true });
  const root = mkdtempSync(join(variants, "unit-errors-"));
  try {
    const dir = join(root, "test");
    mkdirSync(dir);
    writeFileSync(join(dir, "ok.test.ts"), one);
    writeFileSync(join(dir, "error.test.ts"), one + '\nPromise.reject(new Error("unhandled"));');
    copyFileSync(join(import.meta.dir, "unit.ts"), join(dir, "unit.ts"));
    const p = Bun.spawn([process.execPath, "test/unit.ts"], {
      cwd: root,
      env: { ...process.env, UNIT_JOBS: "2" },
      stdout: "pipe",
      stderr: "inherit",
    });
    const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
    expect(code).toBe(1);
    expect(stripVTControlCharacters(out)).toContain("unit totals: 1 pass, 0 fail, 1 error, 2 files");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
