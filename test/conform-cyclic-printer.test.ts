import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// A type holding a list (or a pair in a list) of itself: its printer and its list printer
// call each other, and bend has no mutual recursion in checked defs.
const ROOT = path.resolve(import.meta.dir, "..");
const version = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
const toolchain = path.join(os.homedir(), `projects/.toolchains/bend-${version}/bin/bend`);
const bend = process.env.BEND ? Bun.which(process.env.BEND) : (Bun.which(toolchain) ?? Bun.which("bend"));

test.skipIf(!bend)(
  "a type that holds a list, or a pair in a list, of itself is printed and compared",
  async () => {
    const variants = path.join(ROOT, ".variants");
    fs.mkdirSync(variants, { recursive: true });
    const dir = fs.mkdtempSync(path.join(variants, "cyclic-"));
    try {
      const core = path.join(dir, "cyclic.bend");
      fs.writeFileSync(
        core,
        `import Base

type Tree is Data:
  Leaf{n: U32}
  Node{kids: List<&2, Tree>}

type Rose is Data:
  Rose{n: U32, kids: List<&2, +Sigma<U32, _ => Rose>>}

def tree(n: U32) -> Tree:
  Node{[Leaf{n}, Node{[Leaf{1}]}, Node{[]}]}

def rose(n: U32) -> Rose:
  Rose{n, [(1, Rose{2, []}), (3, Rose{3, [(4, Rose{5, []})]})]}
`,
      );
      const p = Bun.spawn([process.execPath, path.join(ROOT, "test/conformance.ts"), core, "--no-record", "--cases", "3", "--seed", "1"], {
        env: { ...process.env, ...(bend ? { BEND: bend } : {}) },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      if (code !== 0) throw new Error(`exit ${code}\n${err}\n${out}`);
      expect(out).not.toContain("HARNESS FAULT");
      expect(out).toContain("2 compared");
      expect(out).toContain("6 cases, 6 equal, 0 differ, 0 not run");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  25_000,
);
