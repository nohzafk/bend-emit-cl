import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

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
    const file = readFileSync(join(genDir, id + ".lisp"));
    const text = file.toString("utf8");
    const calls = [...text.matchAll(/\(([a-z0-9._-]+)::?\$/g)];
    const counts = [
      file.length,
      text.match(/(?:^|\n)\(defun /g)?.length ?? 0,
      text.match(/\(bforce /g)?.length ?? 0,
      text.match(/\(make-bthunk /g)?.length ?? 0,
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
