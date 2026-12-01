// bun bench/score/static.ts <gen-dir> [--base-package <name>]
// Counts what a generated directory holds (ORDER and <id>.lisp), one row per module and a TOTAL:
//   module  bytes  defuns  bforce  thunks  pc  xcalls  xcalls_base
// bytes excludes provenance annotations so it counts the code, not where it came from.
// xcalls counts the calls into another package, xcalls_base those into Base's.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { defForm, isOriginOption, readLisp, rewriteDefbendOptions } from "../../src/codegen/def-text.ts";

const [genDir, option, packageName, ...extra] = process.argv.slice(2);
if (!genDir || (option !== undefined && (option !== "--base-package" || !packageName || extra.length))) {
  console.error("Usage: bun bench/score/static.ts <gen-dir> [--base-package <name>]");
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
    const code = rewriteDefbendOptions(text.replace(/^;; bend: .*\n/gm, ""), ({ options }) => (options.some(isOriginOption) ? options.filter((option) => !isOriginOption(option)) : undefined));
    const bytes = Buffer.byteLength(code);
    let defs = 0,
      forces = 0,
      thunks = 0,
      pc = 0,
      calls = 0,
      baseCalls = 0;
    for (const _ of readLisp(text, false, {
      onList(form, start) {
        // Count column-zero defs, including the runtime's feature-guarded defs.
        if ((start === 0 || text[start - 1] === "\n") && defForm(form)) defs++;
        const [head, arg] = form;
        if (typeof head !== "string") return;
        if (head === "bforce" && arg !== undefined) forces++;
        if (head === "make-bthunk" && arg !== undefined) thunks++;
        if ((head === "ecase" || head === "cl:ecase") && arg === "$pc") pc++;
        const call = /^([a-z0-9._-]+)::?\$/.exec(head);
        if (call) {
          calls++;
          if (call[1] === basePackage) baseCalls++;
        }
      },
    })) {
      /* consume */
    }
    const counts = [bytes, defs, forces, thunks, pc, calls, baseCalls];
    counts.forEach((count, i) => {
      totals[i] += count;
    });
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
