import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

const root = resolve(import.meta.dir, "..");
// Parallel discovery matches regular files (including dot files) by the case-sensitive suffix below,
// skipping dot directories, node_modules, and symlinks; UNIT_JOBS=1 runs Bun’s own discovery.
const testName = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
function discover(dir = ""): string[] {
  return readdirSync(join(import.meta.dir, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name.startsWith(".") || entry.name === "node_modules" ? [] : discover(file);
    }
    return entry.isFile() && testName.test(entry.name) ? [file] : [];
  });
}
const files = discover().sort();
const jobs = Number(process.env.UNIT_JOBS ?? 4);
if (!Number.isSafeInteger(jobs) || jobs < 1 || files.length === 0) {
  console.error(files.length === 0 ? "No unit test files found" : "UNIT_JOBS must be a positive whole number");
  process.exit(1);
}

// Observed seconds per slow file. Place the longest remaining file in the lightest share;
// unlisted files together take about nine seconds and get a small equal weight.
const seconds = new Map(
  Object.entries({
    "conform-sizes": 9.5,
    "boundary-native": 34.0,
    repro: 28.5,
    variants: 27.6,
    "emit-cl": 26.8,
    image: 12.8,
    concurrency: 10.6,
    debug: 8.5,
    report: 6.3,
    "conform-retry": 6.2,
    conformance: 5.7,
    "conform-waits": 4.8,
    "conform-concurrent": 4.4,
    origins: 2.6,
    bounded: 2.5,
    "conform-wait-report": 2.5,
    "conform-opaque": 2.3,
    "conform-cyclic-printer": 1.8,
    sums: 1.5,
    "sink-fixture": 1.5,
  }).map(([name, time]) => [name + ".test.ts", time]),
);
const shares = Array.from({ length: Math.min(jobs, files.length) }, () => ({ weight: 0, paths: [] as string[] }));
const weight = (file: string) => seconds.get(file) ?? 0.3;
for (const file of files.sort((a, b) => weight(b) - weight(a))) {
  const share = shares.reduce((a, b) => (a.weight <= b.weight ? a : b));
  share.paths.push("./test/" + file);
  share.weight += weight(file);
}

const started = performance.now();
const totals = { pass: 0, fail: 0, errors: 0, files: 0 };
const ok = await Promise.all(
  shares.map(async ({ paths }) => {
    const child = Bun.spawn([process.execPath, "test", ...(jobs === 1 ? ["./test"] : paths)], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    process.stdout.write(out + err);
    // The console reporter writes its footer last on stderr; test output may resemble it.
    const footer = stripVTControlCharacters(err).match(/^ *([0-9]+) pass\r?\n(?:^ *\d+ (?:skip|todo)\r?\n)*^ *(\d+) fail\r?\n(?:^ *(\d+) errors?\r?\n)?(?:^ *\d+ expect\(\) calls?\r?\n)?^Ran \d+ tests? across (\d+) files?\. \[.*\]\s*(?![\s\S])/m);
    if (footer) {
      totals.pass += Number(footer[1]);
      totals.fail += Number(footer[2]);
      totals.errors += Number(footer[3] ?? 0);
      totals.files += Number(footer[4]);
    }
    return status === 0;
  }),
);
const errors = totals.errors ? `, ${totals.errors} error${totals.errors === 1 ? "" : "s"}` : "";
console.log(`unit totals: ${totals.pass} pass, ${totals.fail} fail${errors}, ${totals.files} files, ${((performance.now() - started) / 1000).toFixed(2)} s wall`);
process.exitCode = ok.every(Boolean) ? 0 : 1;
