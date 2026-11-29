import { appendFileSync } from "node:fs";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
import { C } from "../context.ts";
import { die } from "../emit-support.ts";
import type { Name } from "../emit-cl.ts";
import { nodeShow } from "../ir/dump.ts";
import type { Def, Node } from "../ir/node.ts";
import { rebuild } from "../pass/rebuild.ts";
import type { PassNote } from "../pass/values.ts";
import { reportLocal } from "../report.ts";
import { headOf } from "./heads.ts";
import { Unsupported, bodyValues } from "./to-values.ts";

/** Read the value-phase body already installed on the head. */
export function valuesOf(head: Def): Node {
  const values = head.values;
  if (values === undefined) throw new Error("Missing value-phase body of " + Bend.name_key(head.id));
  return values;
}

export function lowerDefValues(k: Name): Def {
  const head = headOf(k);
  try {
    head.values = bodyValues(k, head);
    return head;
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    return die(`${Bend.name_key(k)}: the lowering does not take ${e.message}`);
  }
}

export function rebuildDefValues(head: Def): Node {
  const lowered = valuesOf(head);
  const notes: PassNote[] = [];
  head.values = rebuild(
    {
      u: C.UNIT,
      say: (text) => notes.push({ pass: "rebuild", text }),
      name: (v) => reportLocal(v.hint),
    },
    head,
    lowered,
  );
  if (notes.length > 0) C.PASS_NOTES.set(head.id, notes);
  if (process.env.BEND_EMIT_IR_DUMP && head.values !== lowered) appendFileSync(process.env.BEND_EMIT_IR_DUMP, `(lowered ${JSON.stringify(Bend.name_key(head.id))} ${nodeShow(lowered)})\n`);
  return head.values;
}
