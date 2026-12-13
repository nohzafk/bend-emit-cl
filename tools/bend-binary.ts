// The bend binary, found one way for the whole repository: $BEND if set; else
// $BEND_TOOLCHAINS/bend-<the version BEND_VERSION names>/bin/bend, when that file is
// executable; else bend on PATH. tools/bend-binary.sh is the same order for the shell
// scripts, and the function in tools/hub/hub-sweep.py for the Python tool.
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

/** The Bend version this repository is tested against: what BEND_VERSION holds. */
export function bendVersion(): string {
  return fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
}

/** The bend binary, in the order above; undefined when the machine has none. */
export function findBend(): string | undefined {
  if (process.env.BEND) return process.env.BEND;
  const toolchains = process.env.BEND_TOOLCHAINS;
  if (toolchains) {
    const pinned = path.join(toolchains, `bend-${bendVersion()}`, "bin", "bend");
    try {
      fs.accessSync(pinned, fs.constants.X_OK);
      return pinned;
    } catch {}
  }
  return Bun.which("bend") ?? undefined;
}

/** The bend binary; a run that needs it stops here, and says where one comes from. */
export function requireBend(): string {
  const bend = findBend();
  if (bend) return bend;
  throw new Error(`bend not found (set BEND, set BEND_TOOLCHAINS to a directory holding bend-${bendVersion()}, or install bend)`);
}
