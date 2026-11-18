// Two runs of test/conformance.ts at once, on two cores of one directory: each writes its
// bend driver into that directory (so the core's imports resolve), and neither may run the
// other's. The two cores have a function of the same name that answers differently, so a
// run that ran the other's driver reports a difference. test.sh runs fixtures at once.
import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
let dir = "";

const core = (k: number) => `import Base

def f(n: Nat) -> Nat:
  (n + ${k}n : Nat)
`;

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-concurrent-")));
  fs.writeFileSync(path.join(dir, "one.bend"), core(1));
  fs.writeFileSync(path.join(dir, "two.bend"), core(2));
});

afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("two conformance runs on cores of one directory at once: both equal, no driver left", async () => {
  const runs = ["one", "two"].map((c) => {
    const p = Bun.spawn(["bun", path.join(ROOT, "test/conformance.ts"), path.join(dir, `${c}.bend`), "--cases", "15", "--seed", "1", "--no-record"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    return Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  });
  const done = await Promise.all(runs);
  for (const [code, out, err] of done) {
    expect(out + err).not.toContain("DIFF");
    expect(out).toContain("equal: 15 cases, byte for byte");
    expect(code).toBe(0);
  }
  expect(fs.readdirSync(dir).sort()).toEqual(["one.bend", "two.bend"]);
}, 120_000);
