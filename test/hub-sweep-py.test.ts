import { expect, test } from "bun:test";
import { resolve } from "node:path";

// The Python tests of tools/hub/hub-sweep.py (test/test_hub_sweep.py), run by pytest under uv so that they are part of the unit tests.
test("pytest passes test_hub_sweep.py", () => {
  const root = resolve(import.meta.dir, "..");
  const run = Bun.spawnSync(["uv", "run", "--with", "pytest", "pytest", "-q", "test/test_hub_sweep.py"], { cwd: root, stdout: "pipe", stderr: "pipe" });
  expect(run.stdout.toString() + run.stderr.toString()).toMatch(/\d+ passed/);
  expect(run.exitCode).toBe(0);
});
