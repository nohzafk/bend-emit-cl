// bun bench/score-static.ts <gen-dir> [--base-package <name>]
// Counts what a generated directory holds (ORDER and <id>.lisp), one row per module and a TOTAL:
//   module  bytes  defuns  bforce  thunks  pc  xcalls  xcalls_base
// bytes leaves out the lines that say where a definition came from (";; bend: ..."): those of
// Base hold the absolute path of the emitter's checkout, so they differ from one checkout to
// another. xcalls counts the calls into another package, xcalls_base those into Base's.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { countDefLines } from "../src/codegen/def-text.ts";

const [genDir, option, packageName, ...extra] = process.argv.slice(2);
if (!genDir || (option !== undefined && (option !== "--base-package" || !packageName || extra.length))) {
  console.error("Usage: bun bench/score-static.ts <gen-dir> [--base-package <name>]");
  process.exit(2);
}
const basePackage = packageName ?? "bend.base";

const rows = ["module\tbytes\tdefuns\tbforce\tthunks\tpc\txcalls\txcalls_base"];
const totals = [0, 0, 0, 0, 0, 0, 0];
try {
  statSync(genDir);
  const order = readFileSync(join(genDir, "ORDER"), "utf8");
  for (const id of order.split(/\r?\n/)) {
    if (id === "") continue;
    const text = readFileSync(join(genDir, id + ".lisp"), "utf8");
    const calls = [...text.matchAll(/\(([a-z0-9._-]+)::?\$/g)];
    const counts = [
      Buffer.byteLength(text.replace(/^;; bend: .*\n/gm, "")),
      countDefLines(text),
      text.match(/\(bforce /g)?.length ?? 0,
      text.match(/\(make-bthunk\s/g)?.length ?? 0,
      text.match(/ecase \$pc/g)?.length ?? 0,
      calls.length,
      calls.filter((call) => call[1] === basePackage).length,
    ];
    counts.forEach((count, i) => { totals[i] += count; });
    rows.push([id, ...counts].join("\t"));
  }
} catch (error) {
  const err = error as NodeJS.ErrnoException;
  if (err.code !== "ENOENT") throw error;
  console.error("Missing path: " + err.path);
  process.exit(2);
}

rows.push(["TOTAL", ...totals].join("\t"));
console.log(rows.join("\n"));
