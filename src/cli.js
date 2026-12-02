#!/usr/bin/env bun
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args[0] === "backtrace") {
  const bt = fileURLToPath(new URL("./backtrace.ts", import.meta.url));
  const child = Bun.spawnSync([process.execPath, bt, ...args.slice(1)], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(child.exitCode ?? 1);
}

const bendEntry = fileURLToPath(new URL("../vendor/bend/bend2/bend.ts", import.meta.url));
if (!fs.existsSync(bendEntry)) {
  console.error("bend-emit-cl: vendor/bend is missing; run 'git submodule update --init'");
  process.exit(1);
}

// Keep src/emit-cl.ts as the single owner of argument handling and errors.
const source = fileURLToPath(new URL("./emit-cl.ts", import.meta.url));
const child = Bun.spawnSync([process.execPath, source, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(child.exitCode ?? 1);
