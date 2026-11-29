import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const version = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
const toolchain = path.join(os.homedir(), `projects/.toolchains/bend-${version}/bin/bend`);
const bend = process.env.BEND ? Bun.which(process.env.BEND) : (Bun.which(toolchain) ?? Bun.which("bend"));

test.skipIf(!bend)(
  "native comparison executes the strict argument of a call with runtime inputs",
  async () => {
    const variants = path.join(ROOT, ".variants");
    fs.mkdirSync(variants, { recursive: true });
    const dir = fs.mkdtempSync(path.join(variants, "opaque-"));
    try {
      const core = path.join(dir, "opaque.bend");
      fs.writeFileSync(
        core,
        `import Base

# conformance: skip slow pick -- called by probe

def slow(+n: Nat, a: U32) -> U32:
  match n:
    case 0n: a
    case 1n+p: slow(p, (((a >> 1n : U32) * 1664525 : U32) + 1013904223 : U32))

def pick(f: Bool, x: U32) -> U32:
  match f:
    case False{}: 0
    case True{}: x

def probe(f: Bool, n: Nat) -> U32:
  pick(f, slow(Nat.add(536870912n, n), 1))
`,
      );
      // Time only the real executable, not bend's build or the Lisp lane.
      const timing = path.join(dir, "time");
      const rejected = path.join(dir, "rejected");
      const compiler = path.join(dir, "timed-bend");
      fs.writeFileSync(
        compiler,
        `#!/bin/sh
set -e
"$REAL_BEND" "$1" "$2" "$3.real"
cat > "$3" <<'EOF'
#!/bin/sh
/usr/bin/time -p -o "$NATIVE_TIMING" "$0.real" "$@" || exit $?
"$0.real" > /dev/null 2> "$NATIVE_REJECTED"
echo "$?" >> "$NATIVE_REJECTED"
EOF
chmod +x "$3"
`,
        { mode: 0o755 },
      );
      const p = Bun.spawn([process.execPath, path.join(ROOT, "test/conformance.ts"), core, "--no-record", "--cases", "1", "--seed", "1"], {
        env: { ...process.env, BEND: compiler, REAL_BEND: bend!, NATIVE_TIMING: timing, NATIVE_REJECTED: rejected },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 12_000,
      });
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
      if (code !== 0 || !fs.existsSync(timing)) throw new Error(`exit ${code}\n${err}\n${out}`);
      expect(out).toContain("1 cases, 1 equal, 0 differ, 0 not run, 0 limit");
      expect(Number(/^real (\S+)/m.exec(fs.readFileSync(timing, "utf8"))?.[1])).toBeGreaterThan(0.5);
      expect(fs.readFileSync(rejected, "utf8")).toMatch(/requires one empty seed argument[^\n]*\n2\n$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
