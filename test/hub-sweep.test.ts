import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

// Run the sweep's values stage twice against a fake comparison, without a BendHub download.
const probe = `
import contextlib
import importlib.util
import io
import json
import pathlib
import sys
from unittest.mock import patch

root, work = map(pathlib.Path, sys.argv[1:])
spec = importlib.util.spec_from_file_location("sweep", root / "tools/hub/hub-sweep.py")
sweep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sweep)
lib = work / "lib"
(lib / "a").mkdir(parents=True)
spec_files = {"spec/a.bend", "nested/spec/b.bend"}
compared = {"spec.bend", "specimen/c.bend", "nested/spec"}
files = sorted(spec_files | compared)
units = [dict(name="a", hash="a", file=file, version="1") for file in files]
called = []


class Comparison:
    def __init__(self, cmd, stdout, **kwargs):
        called.append(next(file for file in files if str(cmd[2]).endswith("/" + file)))
        stdout.write(
            b"summary core: 1 functions, 1 compared, 0 skipped; 1 cases, 1 equal, "
            b"0 differ, 0 not run, 0 limit, 0 not a character\\n"
        )

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        pass

    def wait(self, **kwargs):
        return 0


log = work / "run/results.jsonl"
with patch.object(sweep.subprocess, "Popen", Comparison), contextlib.redirect_stdout(io.StringIO()):
    sweep.run_values(str(work), str(root), {"BEND_LIB": str(lib)}, 1, 1, 300, 2, units)
    first = log.read_bytes()
    sweep.run_values(str(work), str(root), {"BEND_LIB": str(lib)}, 1, 1, 300, 2, units)
assert log.read_bytes() == first
assert sorted(called) == sorted(compared), called
rows = [json.loads(line) for line in first.splitlines()]
assert len(rows) == len(files), rows
assert {r["file"] for r in rows if r["cls"] == "RUN_SPEC"} == spec_files, rows
assert {r["file"] for r in rows if r["cls"] == "RUN_EQUAL" and r["equal"] == 1} == compared, rows
for row in rows:
    if row["cls"] == "RUN_SPEC":
        assert row["run_s"] == 0 and all(row[k] == 0 for k in sweep.RUN_COUNTS), row
`;

test("BendHub value sweep skips spec directories and reuses its persisted rows", () => {
  const root = resolve(import.meta.dir, "..");
  const variants = join(root, ".variants");
  mkdirSync(variants, { recursive: true });
  const work = mkdtempSync(join(variants, "sweep-"));
  try {
    const r = Bun.spawnSync(["python3", "-B", "-c", probe, root, work]);
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
