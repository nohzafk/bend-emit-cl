import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const variants = path.join(root, ".variants");
const quick = "def f(n: U32) -> U32:\n  7\n";

async function compare(core: string, build: string, lisp: string, replay = false) {
  fs.mkdirSync(variants, { recursive: true });
  const dir = fs.mkdtempSync(path.join(variants, "wait-report-"));
  try {
    const file = path.join(dir, "core.bend");
    const bend = path.join(dir, "bend");
    const sbcl = path.join(dir, "sbcl");
    const log = path.join(dir, "lisp-runs");
    fs.writeFileSync(file, `import Base\n\n${core}`);
    fs.writeFileSync(bend, `#!/bin/sh\nprintf '%s\n' '#!/bin/sh' "${build}" > "$3"\nchmod +x "$3"\n`, { mode: 0o755 });
    fs.writeFileSync(sbcl, "#!/bin/sh\n" + lisp, { mode: 0o755 });
    if (replay)
      fs.writeFileSync(
        path.join(dir, "record.json"),
        JSON.stringify({
          core: "core.bend",
          selfContained: true,
          modules: null,
          function: "f",
          kind: "diff",
          seed: 1,
          cases: 1,
          input: { shrunk: { values: [{ t: "num", v: 1 }] } },
        }),
      );
    const args = replay ? ["--repro", dir, "--fn-timeout", "0.5"] : [file, "--no-record", "--cases", "3"];
    const p = Bun.spawn([process.execPath, path.join(root, "test/conformance.ts"), ...args], {
      env: { ...process.env, BEND: bend, SBCL: sbcl, REAL_SBCL: process.env.SBCL ?? "sbcl", CASE_LOG: log, CONFORM_NATIVE_CASE_SECS: "0.5", CONFORM_LISP_CASE_SECS: "0.2" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 2_800,
    });
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
    if (err || code === 143) throw new Error(`exit ${code}\n${err}\n${out}`);
    return { code, out, lispRuns: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [] };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Let real SBCL wait in f, then force the whole driver to exit before g answers.
test("a failed Lisp driver spends its waits before the fallback", async () => {
  const r = await compare(
    `@unsafe
def f(n: U32) -> U32:
  f(n)

def g(n: U32) -> U32:
  7
`,
    "echo 'Out{[7, 7, 7], [7, 7, 7]}'",
    String.raw`
for file; do :; done
rows=$(grep -Fc 'format t "[~{' "$file")
if [ "$rows" -eq 2 ]; then
  echo full >> "$CASE_LOG"
  awk '/^\(write-string ", "\)$/{print "(sb-ext:exit :code 1)"} {print}' "$file" > "$file.new"
  mv "$file.new" "$file"
elif grep -qi '(conform.core::f ' "$file"; then
  echo f >> "$CASE_LOG"
else
  echo g >> "$CASE_LOG"
fi
exec "$REAL_SBCL" "$@"
`,
  );
  expect(r.out).toContain("LISP LANE FAILED on the whole file");
  expect(r.lispRuns).toEqual(["full", "g"]);
  expect(r.out.match(/^WAITED 0\.2 s: the Lisp, f\(/gm)).toHaveLength(2);
  expect(r.out).toMatch(/^waited .*: 0 s in 2 runs that ended at their limit$/m);
  expect(r.out).toContain("NOT ASKED after 2 waits: the Lisp, f: 3 cases");
  expect(r.out).toMatch(/^summary .*; 6 cases, 3 equal, 0 differ, 3 not run, 0 limit/m);
}, 3_000);

test("replay reports its waits and their total", async () => {
  const r = await compare(quick, "exec sleep 12", "echo 'Out{[7]}'", true);
  expect(r.code).toBe(2);
  expect(r.out).toContain("NOT RUN by bend native build");
  expect(r.out).toMatch(/^WAITED .*: bend's native build, f\(1\)$/m);
  expect(r.out).toMatch(/^waited .*: \d+ s in 1 runs that ended at their limit$/m);
}, 3_000);
