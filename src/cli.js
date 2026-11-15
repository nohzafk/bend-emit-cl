#!/usr/bin/env bun
import { fileURLToPath } from "node:url";

// Keep src/emit-cl.ts as the single owner of argument handling and errors.
const source = fileURLToPath(new URL("./emit-cl.ts", import.meta.url));
const child = Bun.spawnSync([process.execPath, source, ...process.argv.slice(2)], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(child.exitCode ?? 1);
