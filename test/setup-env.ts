import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

if (!process.env.BEND_LIB) {
  try {
    fs.realpathSync(path.join(os.homedir(), ".bend/lib"));
  } catch {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bend-emit-cl-lib-"));
    process.env.BEND_LIB = dir;
    process.on("exit", () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
  }
}
