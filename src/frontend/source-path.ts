import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const LIB_PREFIX = "bend-lib:";

export function bendLib(): string {
  return path.resolve(process.env.BEND_LIB ?? path.join(os.homedir(), ".bend", "lib"));
}

/** Spell a Bend source file relative to the library or the directory of its JSON file. */
export function portableSourcePath(dir: string, file: string): string {
  const lib = bendLib();
  if (fs.existsSync(lib)) {
    const inLib = path.relative(fs.realpathSync(lib), fs.realpathSync(file));
    if (inLib !== ".." && !inLib.startsWith(".." + path.sep) && !path.isAbsolute(inLib)) return LIB_PREFIX + inLib.split(path.sep).join("/");
  }
  const relative = path.relative(dir, file).split(path.sep).join("/");
  return relative.startsWith(LIB_PREFIX) ? "./" + relative : relative;
}

/** Resolve a source spelling without requiring that the source already exists. */
export function resolveSourcePath(dir: string, source: string): string {
  return source.startsWith(LIB_PREFIX) ? path.join(bendLib(), source.slice(LIB_PREFIX.length)) : path.resolve(dir, source);
}
