import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { imageLoad, manifestRead } from "../src/frontend/load.ts";
import { portableSourcePath, resolveSourcePath } from "../src/frontend/source-path.ts";
import * as Bend from "../vendor/bend/bend2/bend.ts";

let tmp: string;
let dir: string;
let lib: string;
let oldLib: string | undefined;
const librarySource = "0xabc/tables.bend";

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-source-path-"));
  dir = path.join(tmp, "image");
  lib = path.join(tmp, "lib");
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(lib, "0xabc"), { recursive: true });
  oldLib = process.env.BEND_LIB;
  process.env.BEND_LIB = lib;
});

afterEach(() => {
  if (oldLib === undefined) delete process.env.BEND_LIB;
  else process.env.BEND_LIB = oldLib;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("an image manifest loads a bend-lib: source from BEND_LIB", async () => {
  const source = path.join(lib, librarySource);
  fs.writeFileSync(source, "def one() -> Nat:\n  1n\n");
  const file = path.join(dir, "image.json");
  fs.writeFileSync(file, JSON.stringify({ runtime: "bend.runtime", base: { package: "bend.base", file: "base.lisp" }, modules: [{ id: "tables", package: "bend.tables", source: "bend-lib:" + librarySource }] }));
  const manifest = manifestRead(file);
  expect(manifest.modules[0].source).toBe(source);
  const seen = new Map<string, string | null>();
  const book = Bend.book_nil();
  await imageLoad(book, manifest, seen);
  expect(seen.get(fs.realpathSync(source))).toBe("tables");
  expect(book.tlds["tables:one"]?.$).toBe("Def");
});

test("portable source paths round-trip from the library, the JSON directory, and outside both", () => {
  const paths = [
    [path.join(lib, librarySource), "bend-lib:" + librarySource],
    [path.join(dir, "local.bend"), "local.bend"],
    [path.join(tmp, "library-sibling.bend"), "../library-sibling.bend"],
  ];
  for (const [file, spelling] of paths) {
    fs.writeFileSync(file, "");
    expect(portableSourcePath(dir, file)).toBe(spelling);
    expect(fs.realpathSync(resolveSourcePath(dir, spelling))).toBe(fs.realpathSync(file));
  }
  const alias = path.join(dir, "alias.bend");
  fs.symlinkSync(paths[0][0], alias);
  expect(portableSourcePath(dir, alias)).toBe("bend-lib:" + librarySource);
});
