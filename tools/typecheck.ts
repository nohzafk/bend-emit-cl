import * as fs from "node:fs";
import * as path from "node:path";

// The real path, as the directory and as PWD: tsc prints a file's path relative to where it runs, and
// under a symlinked directory (/tmp) a PWD that names the link gives ../../private/tmp/... for every file.
const root = fs.realpathSync(path.resolve(import.meta.dir, ".."));
const proc = Bun.spawn(["bun", "x", "tsc", "-p", root, "--noEmit", "--pretty", "false"], {
  cwd: root,
  env: { ...process.env, PWD: root },
  stdout: "pipe",
  stderr: "pipe",
});

const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);

const combined = [out, err].filter(Boolean).join("\n").trim();
if (code === 0 && !combined) {
  console.log("typecheck: OK (0 errors)");
  process.exit(0);
}

// vendor/bend/bend2/bend.ts is Bend's own source (tools/fetch-bend.sh puts it there, at the commit BEND_SOURCE pins) and carries upstream TS diagnostics.
const lines = combined.split("\n").filter(Boolean);
const ownDiagnostics: string[] = [];
let vendorDiagnostics = 0;
let inVendorDiag = false;

for (const line of lines) {
  const diagMatch = line.match(/^([^(\s][^()]*)\(\d+,\d+\): error TS\d+:/);
  if (diagMatch) {
    inVendorDiag = diagMatch[1].startsWith("vendor/bend/");
    if (inVendorDiag) {
      vendorDiagnostics++;
      continue;
    }
  } else if (inVendorDiag) {
    continue;
  }
  ownDiagnostics.push(line);
}

if (ownDiagnostics.length > 0 || (code !== 0 && vendorDiagnostics === 0)) {
  console.error(ownDiagnostics.join("\n") || combined);
  process.exit(1);
}

console.log(`typecheck: OK (0 project errors; ${vendorDiagnostics} upstream vendor/bend diagnostics ignored)`);
