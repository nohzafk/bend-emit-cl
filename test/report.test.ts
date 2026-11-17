import "./setup-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";

// --report: one line per candidate of each pass it covers, whether the pass applied or
// which check stopped it. test/fixtures/report.bend has, for each pass, a def where it
// applies and one for each condition reachable from Bend source; report_unsafe.bend and
// report_nomaker.bend each hold a condition that stops a pass for a whole core.

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, "test/fixtures");
const CLI = path.join(ROOT, "src/emit-cl.ts");
let tmp = "";

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-report-"));
});
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, BEND_NO_TELEMETRY: "1", ...env },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

// the report's lines of a run: stdout past the wrote line (and the arena's lines)
const reportOf = (out: string): string[] => out.split("\n").filter((l) => l !== "" && !l.startsWith("wrote ") && !l.startsWith("arena:"));

test("report: every line for report.bend, all passes", async () => {
  const r = await cli([path.join(FIXTURES, "report.bend"), path.join(tmp, "all"), "--report"]);
  expect(r.code, r.err).toBe(0);
  expect(r.out.split("\n")[0]).toStartWith("wrote ");
  expect(reportOf(r.out)).toEqual([
    "eager keep.ok [$keep_ok]: applied, parameter x never holds a thunk",
    "eager e.ok [$e_ok]: applied, parameter k never holds a thunk",
    "eager keep.call [$keep_call]: declined: argument for x at the call in e.call is not cheap: it calls deep",
    "eager e.call [$e_call]: applied, parameter n never holds a thunk",
    "eager keep.nat [$keep_nat]: declined: argument for x at the call in e.nat is not cheap: it does Nat arithmetic, which can fail on overflow",
    "eager e.nat [$e_nat]: applied, parameter n never holds a thunk",
    "eager keep.str [$keep_str]: declined: argument for x at the call in e.str is not cheap: it works on a string",
    "eager e.str [$e_str]: applied, parameter s never holds a thunk",
    "eager keep.arr [$keep_arr]: declined: argument for x at the call in e.arr is not cheap: it makes an array",
    "eager e.arr [$e_arr]: applied, parameter k never holds a thunk",
    "eager keep.f32 [$keep_f32]: declined: argument for x at the call in e.f32 is not cheap: it does F32 work, which can signal on a NaN",
    "eager e.f32 [$e_f32]: applied, parameter f never holds a thunk",
    "eager keep.force [$keep_force]: declined: argument for x at the call in pass.force is not cheap: it forces a value that may be a thunk",
    "eager pass.force [$pass_force]: declined: argument for y at the call in e.force is not cheap: it calls deep",
    "eager e.force [$e_force]: applied, parameter n never holds a thunk",
    "eager keep.var [$keep_var]: declined: argument for x at the call in pass.var is y, which may hold a thunk",
    "eager pass.var [$pass_var]: declined: argument for y at the call in e.var is not cheap: it calls deep",
    "eager e.var [$e_var]: applied, parameter n never holds a thunk",
    "eager keep.big [$keep_big]: declined: argument for x at the call in e.big is not cheap: it takes more than 64 operations, counting the bodies of the defs it calls",
    "eager e.big [$e_big]: applied, parameter k never holds a thunk",
    "eager keep.div [$keep_div]: declined: argument for x at the call in e.div is not cheap: it divides",
    "eager e.div [$e_div]: applied, parameter k never holds a thunk",
    "eager keep.clo [$keep_clo]: declined: argument for x at the call in e.clo.of is not cheap: it calls a closure",
    "eager e.clo.of [$e_clo_of]: applied, parameter f never holds a thunk",
    "eager e.clo.of [$e_clo_of]: applied, parameter k never holds a thunk",
    "eager e.clo [$e_clo]: applied, parameter k never holds a thunk",
    "eager p.lz.go [$p_lz_go]: declined: argument for r at the call in p.lz.go is not cheap: it calls deep",
    "eager p.lz.go [$p_lz_go]: applied, parameter m never holds a thunk",
    "eager p.lz [$p_lz]: applied, parameter x never holds a thunk",
    "pairs p.sum [$p_sum]: applied, twin $p_sum$s0 takes r apart",
    "pairs p.mk [$p_mk]: applied, twin $p_mk$mv returns the result as values",
    "pairs p.whole [$p_whole]: declined: parameter r: it is used whole, passed to p.sum",
    "pairs p.nest [$p_nest]: applied, twin $p_nest$mv returns the result as values",
    "pairs p.nest [$p_nest]: declined: parameter r: it is used whole, put into a pair",
    "pairs p.nest.sum [$p_nest_sum]: applied, twin $p_nest_sum$s0 takes t apart",
    "pairs p.outer [$p_outer]: declined: parameter r: no call passes it a pair made at the call",
    "pairs p.pass [$p_pass]: declined: parameter r: no call passes it a pair made at the call",
    "pairs p.pass [$p_pass]: declined: the result: no end of the body makes a pair (a pair made there, an array read or swap, a Nat division, or a call of a def that makes one)",
    "pairs p.mkpub [$p_mkpub]: declined: the result: no call takes it apart where it is made",
    "pairs p.lz.go [$p_lz_go]: declined: parameter r: the loop sets it to a thunk, which is not known to be a pair made there",
    "pairs p.rec [$p_rec]: declined: parameter r: it is used whole, stored in a record",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s0 takes r0 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s1 takes r1 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s2 takes r2 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s3 takes r3 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s0_1 takes r0 and r1 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s0_2 takes r0 and r2 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s0_3 takes r0 and r3 apart",
    "pairs p.cap [$p_cap]: applied, twin $p_cap$s1_2 takes r1 and r2 apart",
    "pairs p.cap [$p_cap]: declined: parameter r4: 8 twins already made for this def",
    "pairs p.cap1 [$p_cap1]: declined: parameter s1: it is used whole, passed to p.cap",
    "pairs p.cap1 [$p_cap1]: declined: parameter s2: it is used whole, passed to p.cap",
    "pairs p.cap1 [$p_cap1]: declined: parameter s3: it is used whole, passed to p.cap",
    "pairs p.cap1 [$p_cap1]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap2 [$p_cap2]: declined: parameter s0: it is used whole, passed to p.cap",
    "pairs p.cap2 [$p_cap2]: declined: parameter s2: it is used whole, passed to p.cap",
    "pairs p.cap2 [$p_cap2]: declined: parameter s3: it is used whole, passed to p.cap",
    "pairs p.cap2 [$p_cap2]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap3 [$p_cap3]: declined: parameter s0: it is used whole, passed to p.cap",
    "pairs p.cap3 [$p_cap3]: declined: parameter s1: it is used whole, passed to p.cap",
    "pairs p.cap3 [$p_cap3]: declined: parameter s3: it is used whole, passed to p.cap",
    "pairs p.cap3 [$p_cap3]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap4 [$p_cap4]: declined: parameter s0: it is used whole, passed to p.cap",
    "pairs p.cap4 [$p_cap4]: declined: parameter s1: it is used whole, passed to p.cap",
    "pairs p.cap4 [$p_cap4]: declined: parameter s2: it is used whole, passed to p.cap",
    "pairs p.cap4 [$p_cap4]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap5 [$p_cap5]: declined: parameter s2: it is used whole, passed to p.cap",
    "pairs p.cap5 [$p_cap5]: declined: parameter s3: it is used whole, passed to p.cap",
    "pairs p.cap5 [$p_cap5]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap6 [$p_cap6]: declined: parameter s1: it is used whole, passed to p.cap",
    "pairs p.cap6 [$p_cap6]: declined: parameter s3: it is used whole, passed to p.cap",
    "pairs p.cap6 [$p_cap6]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap7 [$p_cap7]: declined: parameter s1: it is used whole, passed to p.cap",
    "pairs p.cap7 [$p_cap7]: declined: parameter s2: it is used whole, passed to p.cap",
    "pairs p.cap7 [$p_cap7]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap8 [$p_cap8]: declined: parameter s0: it is used whole, passed to p.cap",
    "pairs p.cap8 [$p_cap8]: declined: parameter s3: it is used whole, passed to p.cap",
    "pairs p.cap8 [$p_cap8]: declined: parameter s4: it is used whole, passed to p.cap",
    "pairs p.cap9 [$p_cap9]: declined: parameter s0: it is used whole, passed to p.cap",
    "pairs p.cap9 [$p_cap9]: declined: parameter s1: it is used whole, passed to p.cap",
    "pairs p.cap9 [$p_cap9]: declined: parameter s2: it is used whole, passed to p.cap",
    "pairs p.cap9 [$p_cap9]: declined: parameter s3: it is used whole, passed to p.cap",
    "reuse w.bump [$w_bump]: applied, fills in o",
    "reuse w.via [$w_via]: applied, fills in o, handing it to $w_mk$r",
    "reuse w.arm [$w_arm]: declined: parameter o: the body does not start by reading its fields in a let",
    "reuse w.two [$w_two]: applied, fills in o",
    "reuse w.two [$w_two]: declined: parameter q: the def already fills in o",
    "reuse w.toloop [$w_toloop]: declined: parameter o: no end of the body makes a W or calls a def that returns one it makes",
  ]);
});

test("report: a pass list reports those passes only, in the same lines", async () => {
  const all = reportOf((await cli([path.join(FIXTURES, "report.bend"), path.join(tmp, "all2"), "--report"])).out);
  const some = await cli(["--report", "reuse,eager", path.join(FIXTURES, "report.bend"), path.join(tmp, "some")]);
  expect(some.code, some.err).toBe(0);
  expect(reportOf(some.out)).toEqual(all.filter((l) => l.startsWith("eager ") || l.startsWith("reuse ")));
  const eq = await cli([path.join(FIXTURES, "report.bend"), path.join(tmp, "eq"), "--report=pairs"]);
  expect(reportOf(eq.out)).toEqual(all.filter((l) => l.startsWith("pairs ")));
});

test("report: conditions that stop a pass for the whole core", async () => {
  const unsafe = await cli([path.join(FIXTURES, "report_unsafe.bend"), path.join(tmp, "unsafe"), "--report"]);
  expect(unsafe.code, unsafe.err).toBe(0);
  expect(reportOf(unsafe.out)).toEqual(["reuse v.bump [$v_bump]: declined: parameter o: the core has an @unsafe def, v.twice, which may use a record twice"]);
  const none = await cli([path.join(FIXTURES, "report_nomaker.bend"), path.join(tmp, "none"), "--report"]);
  expect(none.code, none.err).toBe(0);
  expect(reportOf(none.out)).toEqual(["reuse v.toloop [$v_toloop]: declined: parameter o: no def of this core that is not a loop returns a V it makes"]);
});

test("report: a pass switched off, --arena and --iface say so", async () => {
  const core = path.join(FIXTURES, "report.bend");
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const r = await cli([core, path.join(tmp, "sw"), ...args], env);
    expect(r.code, r.err).toBe(0);
    return reportOf(r.out);
  };
  expect(await run(["--report", "eager"], { BEND_CL_EAGER: "off" })).toContain(
    "eager keep.ok [$keep_ok]: declined: parameter x may hold a thunk: BEND_CL_EAGER=off switches the pass off",
  );
  expect(await run(["--report", "eager", "--iface", path.join(tmp, "iface")])).toContain(
    "eager keep.ok [$keep_ok]: declined: parameter x may hold a thunk: with --iface a core of another module may call keep.ok and pass one",
  );
  expect(await run(["--report", "pairs"], { BEND_CL_PAIRS: "heap" })).toContain("pairs p.sum [$p_sum]: declined: BEND_CL_PAIRS=heap switches the pass off");
  expect(await run(["--report", "reuse"], { BEND_CL_REUSE: "off" })).toEqual([
    "reuse w.bump [$w_bump]: declined: parameter o: BEND_CL_REUSE=off switches the pass off",
    "reuse w.via [$w_via]: declined: parameter o: BEND_CL_REUSE=off switches the pass off",
    "reuse w.arm [$w_arm]: declined: parameter o: BEND_CL_REUSE=off switches the pass off",
    "reuse w.two [$w_two]: declined: parameter o: BEND_CL_REUSE=off switches the pass off",
    "reuse w.two [$w_two]: declined: parameter q: BEND_CL_REUSE=off switches the pass off",
    "reuse w.toloop [$w_toloop]: declined: parameter o: BEND_CL_REUSE=off switches the pass off",
  ]);
  expect(await run(["--report", "reuse", "--arena"])).toContain(
    "reuse w.bump [$w_bump]: declined: parameter o: with --arena the pass is off: a cell on the heap must not come to point into an arena",
  );
}, 60_000);

test("report: a pass name the report does not know is a usage error", async () => {
  const core = path.join(FIXTURES, "report.bend");
  for (const args of [["--report", "eager,bogus"], ["--report=bogus"], ["--report", "bogus"]]) {
    const r = await cli([core, path.join(tmp, "bad"), ...args]);
    expect(r.code, args.join(" ")).toBe(2);
    expect(r.err).toContain("--report: unknown pass bogus");
  }
  await expect(emitCl(core, path.join(tmp, "bad2"), undefined, { report: ["bogus"] })).rejects.toThrow("unknown pass for the report: bogus");
});

test("report: nothing is left over from one emit to the next in a process", async () => {
  const nested = path.join(FIXTURES, "nested_pairs.bend");
  const reuse = path.join(FIXTURES, "reuse.bend");
  const fresh = reportOf((await cli([reuse, path.join(tmp, "fresh"), "--report"])).out);
  expect(fresh.length).toBeGreaterThan(0);
  const a = await emitCl(nested, path.join(tmp, "p1"), undefined, { report: ["eager", "pairs", "reuse"] });
  expect(a.report.length).toBeGreaterThan(0);
  const b = await emitCl(reuse, path.join(tmp, "p2"), undefined, { report: ["eager", "pairs", "reuse"] });
  expect(b.report).toEqual(fresh);
  const c = await emitCl(nested, path.join(tmp, "p3"));
  expect(c.report).toEqual([]);
}, 60_000);

// Every BEND_CL_* switch of a pass, one at a time (test/conformance.ts's single modes).
const SWITCHES: Record<string, string>[] = [
  {},
  { BEND_CL_PICK: "call" },
  { BEND_CL_EAGER: "off" },
  { BEND_CL_BUILD: "off" },
  { BEND_CL_FWD: "off" },
  { BEND_CL_REBUILD: "off" },
  { BEND_CL_REUSE: "off" },
  { BEND_CL_PAIRS: "heap" },
  { BEND_CL_PAIRS: "shallow" },
  { BEND_CL_FRAMES: "stack" },
  { BEND_CL_FRAMES: "closure" },
  { BEND_CL_INLINE_MAX: "0" },
];

test("report: the Lisp and the map are the same with and without --report, for every fixture and switch", async () => {
  const names = fs.readdirSync(FIXTURES).filter((f) => f.endsWith(".bend")).map((f) => f.slice(0, -5)).sort();
  const jobs: (() => Promise<void>)[] = [];
  names.forEach((name) =>
    SWITCHES.forEach((env, i) =>
      jobs.push(async () => {
        const core = path.join(FIXTURES, `${name}.bend`);
        const arena = name === "arena" ? ["--arena"] : [];
        const dirs = [path.join(tmp, "d6", name, `${i}-off`), path.join(tmp, "d6", name, `${i}-on`)];
        const [off, on] = await Promise.all([cli([core, dirs[0], ...arena], env), cli([core, dirs[1], ...arena, "--report"], env)]);
        const what = `${name} ${JSON.stringify(env)}`;
        expect(off.code, `${what}: ${off.err}`).toBe(0);
        expect(on.code, `${what}: ${on.err}`).toBe(0);
        for (const ext of [".lisp", ".map.json"]) {
          const a = fs.readFileSync(path.join(dirs[0], name + ext), "utf8");
          const b = fs.readFileSync(path.join(dirs[1], name + ext), "utf8");
          expect(b === a, `${what}: ${ext} differs with --report`).toBe(true);
        }
      }),
    ),
  );
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]();
  };
  await Promise.all(Array.from({ length: 8 }, worker));
}, 600_000);
