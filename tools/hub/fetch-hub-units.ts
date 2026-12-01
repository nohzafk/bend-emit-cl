#!/usr/bin/env bun
// bun tools/hub/fetch-hub-units.ts [<work-dir>]
// Rate-paced HTTP/2 fetcher for BendHub pure packages (latest version per name).
// Seeds .bend files from BEND_LIB or ~/.bend/lib when available, paces requests globally,
// and honors Retry-After / 429 cooldowns across all workers.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const HUB = "https://hub.bend-lang.com";
const SKIP = /laws|proof|test|bench|example|demo/i;
const CONCURRENCY = 8;
const SLOT_MS = 85;
const LOCAL_BEND_LIB = process.env.BEND_LIB ?? path.join(os.homedir(), ".bend", "lib");

interface IndexEntry {
  hash: string;
}

interface PackageMeta {
  hash: string;
  name?: string;
  version: string;
  ts: number;
  native: unknown;
  native_via?: unknown;
  entry?: string | null;
  deps?: string[];
  files: Record<string, number> | string[];
}

function cmpVersion(a: PackageMeta, b: PackageMeta): number {
  const pa = a.version.split(".").map(Number);
  const pb = b.version.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.ts - b.ts;
}

function fileList(pkg: PackageMeta): string[] {
  return Array.isArray(pkg.files) ? pkg.files : Object.keys(pkg.files);
}

function unitFiles(pkg: PackageMeta): string[] {
  if (pkg.entry) return [pkg.entry];
  return fileList(pkg)
    .filter((f) => f.endsWith(".bend") && !SKIP.test(f))
    .sort();
}

let nextSlot = 0;
let cooldownUntil = 0;
let lastCooldownLog = 0;

async function acquireSlot(): Promise<void> {
  while (true) {
    const now = Date.now();
    if (now < cooldownUntil) {
      await Bun.sleep(cooldownUntil - now + 20);
      continue;
    }
    const target = Math.max(now, nextSlot);
    nextSlot = target + SLOT_MS;
    if (target > now) await Bun.sleep(target - now);
    if (Date.now() >= cooldownUntil) return;
  }
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    await acquireSlot();
    try {
      const res = await fetch(url, { headers: { "User-Agent": "curl/8" } });
      if (res.status === 429 || res.status === 503) {
        const ra = Number(res.headers.get("retry-after"));
        const waitSec = Number.isFinite(ra) && ra > 0 ? Math.min(90, ra) : Math.min(60, 15 * (attempt + 1));
        const until = Date.now() + waitSec * 1000;
        if (until > cooldownUntil) {
          cooldownUntil = until;
          if (Date.now() - lastCooldownLog > 5000) {
            lastCooldownLog = Date.now();
            console.log(`  rate limited (${res.status}), cooling down ${waitSec}s...`);
          }
        }
        lastErr = new Error(`HTTP ${res.status} ${res.statusText}`);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      await Bun.sleep(1000 * (attempt + 1));
    }
  }
  throw new Error(`${url}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function fetchAll(tasks: { url: string; dest: string }[], label: string): Promise<void> {
  const todo = tasks.filter((t) => !fs.existsSync(t.dest) || fs.statSync(t.dest).size === 0);
  if (todo.length === 0) return;
  console.log(`fetching ${todo.length} ${label} (concurrency=${CONCURRENCY}, slot=${SLOT_MS}ms)...`);
  let idx = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    while (idx < todo.length) {
      const item = todo[idx++]!;
      const body = await fetchBytes(item.url);
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      const tmp = item.dest + ".part";
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, item.dest);
      done++;
      if (done % 200 === 0 || done === todo.length) console.log(`  ${label}: ${done}/${todo.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
}

async function main(): Promise<void> {
  const work = path.resolve(process.argv[2] ?? "/tmp/bendhub-census");
  fs.mkdirSync(work, { recursive: true });
  const indexPath = path.join(work, "index.json");
  if (!fs.existsSync(indexPath) || fs.statSync(indexPath).size === 0) {
    console.log("fetching index.json...");
    const bytes = await fetchBytes(`${HUB}/index.json`);
    const tmp = indexPath + ".part";
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, indexPath);
  }
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8")) as IndexEntry[];
  const hashes = index.map((e) => e.hash);
  const metaTasks = hashes.map((h) => ({ url: `${HUB}/package/${h}.json`, dest: path.join(work, "meta", `${h}.json`) }));
  await fetchAll(metaTasks, "package metadata");

  const meta = new Map<string, PackageMeta>();
  for (const h of hashes) meta.set(h, JSON.parse(fs.readFileSync(path.join(work, "meta", `${h}.json`), "utf8")) as PackageMeta);

  const latest = new Map<string, PackageMeta>();
  for (const d of meta.values()) {
    if (!d.name) continue;
    const prev = latest.get(d.name);
    if (!prev || cmpVersion(d, prev) > 0) latest.set(d.name, d);
  }

  const isEmpty = (v: unknown): boolean => !v || (Array.isArray(v) && v.length === 0);
  const pure = [...latest.values()].filter((d) => isEmpty(d.native) && isEmpty(d.native_via)).map((d) => d.hash);
  console.log(`${latest.size} names, ${pure.length} pure at their latest version`);

  const need = new Set<string>();
  const todo = [...pure];
  while (todo.length > 0) {
    const h = todo.pop()!;
    if (need.has(h) || !meta.has(h)) continue;
    need.add(h);
    for (const dep of meta.get(h)!.deps ?? []) todo.push(dep);
  }

  const libDir = path.join(work, "lib");
  let seeded = 0;
  const fileTasks: { url: string; dest: string }[] = [];
  for (const h of [...need].sort()) {
    const pkg = meta.get(h)!;
    for (const f of fileList(pkg)) {
      if (!f.endsWith(".bend")) continue;
      const dest = path.join(libDir, h, f);
      if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
        const cached = path.join(LOCAL_BEND_LIB, h, f);
        if (fs.existsSync(cached) && fs.statSync(cached).size > 0) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(cached, dest);
          seeded++;
          continue;
        }
      }
      const encoded = f.split("/").map(encodeURIComponent).join("/");
      fileTasks.push({ url: `${HUB}/${h}/${encoded}`, dest });
    }
  }
  if (seeded > 0) console.log(`seeded ${seeded} .bend files from local cache`);
  await fetchAll(fileTasks, ".bend files");

  const namesDir = path.join(libDir, "names");
  fs.mkdirSync(namesDir, { recursive: true });
  for (const d of meta.values()) {
    if (d.name) fs.writeFileSync(path.join(namesDir, `${d.name}@${d.version}`), `${d.hash}\n`);
  }
  console.log(`${need.size} packages with dependencies ready in lib/`);

  const pureSet = new Set(pure);
  const visited = new Set<string>();
  const order: string[] = [];
  const visit = (h: string): void => {
    if (visited.has(h)) return;
    visited.add(h);
    for (const dep of meta.get(h)?.deps ?? []) if (pureSet.has(dep)) visit(dep);
    order.push(h);
  };
  for (const h of [...pure].sort((a, b) => (meta.get(a)!.name ?? "").localeCompare(meta.get(b)!.name ?? ""))) visit(h);

  const packages: Record<string, { name: string; version: string }> = {};
  const units: { pkg: string; version: string; hash: string; file: string; isSpec: boolean }[] = [];
  for (const h of order) {
    const pkg = meta.get(h)!;
    packages[h] = { name: pkg.name!, version: pkg.version };
    for (const f of unitFiles(pkg)) {
      units.push({ pkg: pkg.name!, version: pkg.version, hash: h, file: f, isSpec: f.split("/").slice(0, -1).includes("spec") });
    }
  }

  const outPath = path.join(work, "units.json");
  fs.writeFileSync(outPath, JSON.stringify({ packages, units }, null, 1));
  console.log(`wrote ${units.length} units from ${order.length} pure packages to units.json`);
}

await main();
