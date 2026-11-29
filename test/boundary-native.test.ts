import "./setup-env.ts";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { emitCl } from "../src/emit-cl.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const ROW_TIMEOUT = 30_000;
const CAP_TEXT = "a Nat past the largest immediate 2^48-1";
const ALLOC_TEXT = { lisp: "more than this Lisp can allocate", native: "an array past the deepest block class" };
type Outcome = number | "CAP" | "ALLOC";
type Row = [def: string, args: (number | boolean)[], lisp: Outcome, native: Outcome];

// All runtime calls in emit-cl.test.ts's boundary test are included. Nat.show
// can print every result, and each argument is a Nat or Bool literal.
const rows: Row[] = [
  ["in_let", [3], 7, 7],
  ["in_let", [60], "CAP", "CAP"],
  ["in_field", [3], 7, 7],
  ["in_field", [60], "CAP", "CAP"],
  ["in_apply", [3], 7, 7],
  ["in_apply", [60], "CAP", "CAP"],
  ["in_arg", [3], 7, 7],
  ["in_arg", [60], "CAP", "CAP"],
  ["in_round", [3], 7, 7],
  ["in_round", [60], "CAP", "CAP"],
  ["in_round_of_two", [3], 7, 7],
  ["in_round_of_two", [60], "CAP", "CAP"],
  ["in_round_of_sunk", [3], 7, 7],
  ["in_round_of_sunk", [60], "CAP", "CAP"],
  ["in_round_of_fields", [3], 7, 7],
  ["in_round_of_fields", [60], "CAP", "CAP"],
  ["in_round_of_other", [3], 7, 7],
  ["in_round_of_other", [60], "CAP", "CAP"],
  ["in_piece", [3], 7, 7],
  ["in_piece", [60], "CAP", "CAP"],
  ["in_operand", [3], 7, 7],
  ["in_operand", [60], "CAP", "CAP"],
  ["past_arm", [3], 7, 7],
  ["past_arm", [60], 7, 7],
  ["past_pick", [3], 7, 7],
  ["past_pick", [60], 7, "CAP"],
  ["past_and", [3], 7, 7],
  ["past_and", [60], 7, "CAP"],
  ["past_or", [3], 7, 7],
  ["past_or", [60], 7, "CAP"],
  ["past_lambda", [3], 7, 7],
  ["past_lambda", [60], 7, 7],
  ["in_order.let", [3, 0], 1, 1],
  ["in_order.let", [60, 40], "CAP", "CAP"],
  ["in_order.bind", [3, 0], 1, 1],
  ["in_order.bind", [60, 40], "CAP", "CAP"],
  ["past_pick.of", [false, 60], 7, "CAP"],
  ["past_pick.of", [true, 3], 7, 7],
  ["past_pick.of", [true, 60], "CAP", "CAP"],
  ["past_and.of", [false, 60], 7, "CAP"],
  ["past_and.of", [true, 3], 7, 7],
  ["past_and.of", [true, 60], "CAP", "CAP"],
  ["past_or.of", [true, 60], 7, "CAP"],
  ["past_or.of", [false, 3], 7, 7],
  ["past_or.of", [false, 60], "CAP", "CAP"],
];

function findBend() {
  if (process.env.BEND) return Bun.which(process.env.BEND);
  const version = fs.readFileSync(path.join(ROOT, "BEND_VERSION"), "utf8").trim();
  const toolchain = path.join(os.homedir(), `projects/.toolchains/bend-${version}/bin/bend`);
  return Bun.which(toolchain) ?? Bun.which("bend");
}

function findSbcl() {
  const available = (process.env.SBCL && Bun.which(process.env.SBCL)) || Bun.which("sbcl");
  if (available) return available;
  if (fs.existsSync("/nix/store")) {
    for (const entry of fs.readdirSync("/nix/store")) {
      if (!entry.includes("-sbcl-")) continue;
      const candidate = Bun.which(`/nix/store/${entry}/bin/sbcl`);
      if (candidate) return candidate;
    }
  }
}

const bend = findBend();
const sbcl = findSbcl();

async function run(cmd: string[], cwd: string, deadline: number) {
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error(`Deadline expired before running ${cmd.join(" ")}`);
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    env: { ...process.env, BEND_NO_TELEMETRY: "1" },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

function outcome(result: Awaited<ReturnType<typeof run>>, lane: keyof typeof ALLOC_TEXT, call: string): Outcome {
  const printed = result.out.trim();
  const diagnostic = result.out + "\n" + result.err;
  if (result.code === 0 && /^\d+$/.test(printed)) return Number(printed);
  if (result.code === 1 && diagnostic.includes(CAP_TEXT)) return "CAP";
  if (result.code === 1 && diagnostic.includes(ALLOC_TEXT[lane])) return "ALLOC";
  throw new Error(`${lane}: unexpected exit ${result.code} from ${call}:\n${diagnostic}`);
}

test.skipIf(!bend || !sbcl)(
  "boundary: Lisp does not hit the Nat cap where native Bend answers",
  async () => {
    const tmp = fs.mkdtempSync(path.join(ROOT, ".boundary-native-"));
    try {
      const fixture = path.join(tmp, "boundary.bend");
      fs.copyFileSync(path.join(ROOT, "test/fixtures/boundary.bend"), fixture);
      const { lispPath } = await emitCl(fixture, tmp);
      const fasl = lispPath.replace(/\.lisp$/, ".fasl");
      const lispCmd = [sbcl!, "--control-stack-size", "512MB", "--dynamic-space-size", "2048", "--noinform", "--non-interactive"];
      const compile = await run([...lispCmd, "--eval", `(compile-file ${JSON.stringify(lispPath)} :verbose nil :print nil)`], tmp, Date.now() + ROW_TIMEOUT);
      expect(compile.code, compile.out + compile.err).toBe(0);

      const observed: { call: string; lisp: Outcome; native: Outcome }[] = [];
      for (const [def, args] of rows) {
        const deadline = Date.now() + ROW_TIMEOUT;
        const bendArgs = args.map((a) => (typeof a === "number" ? `${a}n` : a ? "True{}" : "False{}")).join(", ");
        const call = `${def}(${bendArgs})`;
        fs.writeFileSync(path.join(tmp, "call.bend"), ["import Base", "import ./boundary.bend as K", "", "def main() -> IO(Unit):", `  IO.print(Nat.show(K.${call}))`, ""].join("\n"));
        const build = await run([bend!, "call.bend", "-o", "call"], tmp, deadline);
        expect(build.code, `build ${call}:\n${build.out}${build.err}`).toBe(0);
        const native = outcome(await run(["./call"], tmp, deadline), "native", call);

        const lispDef = def.replace(/[_.]/g, "-");
        const lispArgs = args.map((a) => (typeof a === "number" ? a : a ? "t" : "nil")).join(" ");
        const evalForm = `(handler-case (format t "~D~%" (bend.boundary:${lispDef} ${lispArgs}))
        (error (e) (format *error-output* "~A~%" e) (sb-ext:exit :code 1)))`;
        const lisp = outcome(await run([...lispCmd, "--load", fasl, "--eval", evalForm], tmp, deadline), "lisp", call);
        observed.push({ call, lisp, native });
      }

      const reversed = observed.filter(({ lisp, native }) => lisp === "CAP" && typeof native === "number");
      expect(reversed, "calls that hit the Lisp Nat cap but returned a native value").toEqual([]);
      for (const [i, { call, lisp, native }] of observed.entries()) {
        const [, , expectedLisp, expectedNative] = rows[i]!;
        expect(lisp, `Lisp: ${call}`).toBe(expectedLisp);
        expect(native, `native: ${call}`).toBe(expectedNative);
        if (lisp !== native) {
          expect(typeof lisp === "number" && native === "CAP", `unexpected difference: ${call} (Lisp ${lisp}, native ${native})`).toBe(true);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
  (rows.length + 1) * ROW_TIMEOUT,
);
