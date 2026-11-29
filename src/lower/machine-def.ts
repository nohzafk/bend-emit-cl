import { appendFileSync } from "node:fs";
import * as Bend from "../../vendor/bend/bend2/bend.ts";
import { formOf, formRead, formSame } from "../codegen/form.ts";
import { sx_parse } from "../codegen/lisp-forms.ts";
import { name_local } from "../codegen/naming.ts";
import { show, showArm } from "../codegen/print.ts";
import { C } from "../context.ts";
import { die } from "../emit-support.ts";
import type { Name, Scope } from "../emit-cl.ts";
import { fun_of, intr_of } from "../frontend/terms.ts";
import { nodeShow } from "../ir/dump.ts";
import { fresh, ref, varShow } from "../ir/node.ts";
import type { Def, Node, Param } from "../ir/node.ts";
import { tyShow } from "../ir/types.ts";
import { sx_strict } from "../pass/form-strictness.ts";
import { scope_new } from "./emit.ts";
import { TWINS, defClTypes, headOf, headParams } from "./heads.ts";
import { bodyMachine } from "./to-machine.ts";
import { Unsupported } from "./to-values.ts";
import { lowerDefValues, rebuildDefValues, valuesOf } from "./value-body.ts";

// A loop's arms are discovered from its head, not from the value stage's list of defs.
// An arm without a value body is lowered here, after allocating this copy's parameters.
function loopArmValuesOnDemand(k: Name): Node {
  return headOf(k).values ?? rebuildDefValues(lowerDefValues(k));
}

// The def's body through the IR: Bend terms, the value phase, the machine phase. names: the def's scope after its parameters were named.
function bodyOf(k: Name, names: Scope, values: Node, head: Def = headOf(k)): Node {
  try {
    const own = headOf(k);
    const machine = bodyMachine(
      head,
      values,
      own.params.map((p) => p.v),
      names,
    );
    // BEND_EMIT_IR_DUMP=<file>: each body in both phases, appended each time it is lowered; before that, once, the
    // value-phase body as it was before the passes, where they changed it
    if (process.env.BEND_EMIT_IR_DUMP) appendFileSync(process.env.BEND_EMIT_IR_DUMP, `(body ${JSON.stringify(Bend.name_key(k))}\n  (:params${head.params.map((p) => ` (${varShow(p.v)} ${tyShow(p.v.ty)})`).join("")})\n  (:values ${nodeShow(values)})\n  (:machine ${nodeShow(machine)}))\n`);
    return machine;
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    return die(`${Bend.name_key(k)}: the lowering does not take ${e.message}`);
  }
}

/** With BEND_EMIT_IR_CHECK set: the node's form is what its text reads as, or the emit stops. */
export function formCheck(k: Name, node: Node, text: string): void {
  const read = sx_parse(text);
  if (read.length !== 1 || !formSame(formOf(node), formRead(read[0]!))) die(`${Bend.name_key(k)}: the form of a node is not what its text reads as: ${text}`);
}

export function cl_def(k: Name): boolean {
  // a twin has a head and a value-phase body, and nothing in Bend's book
  if (!TWINS.has(k) && intr_of(k)) return false;
  const head = headOf(k);
  const sc = scope_new(k);
  const srcNames = (d: Name): string[] => (TWINS.has(d) ? headOf(d).params.map((p) => p.v.hint) : fun_of(d).live.map(([, x]) => x));
  const live = srcNames(k);
  // the head's loop: a def that became an entry of a twin is no loop any more
  const loop = head.loop;

  const stub = C.DUP_STUBS.has(k);
  if (stub || loop.length === 0) {
    const params = live.map((x) => name_local(sc, x));
    headParams(k, params);
    if (!stub) {
      const node = bodyOf(k, sc, valuesOf(head));
      head.body = node;
      if (process.env.BEND_EMIT_IR_CHECK) formCheck(k, node, show(node));
    }
    // The file emits data types in the order they are first seen during lowering.
    defClTypes(head);
    return true;
  }

  // Each def of a loop holds the whole loop, so an arm's parameters are variables of this def's copy of it.
  const armParams: Param[][] = [];
  const bodies: Node[] = [];
  loop.forEach((d) => {
    const fx: Scope = { def: d, fresh: new Map(), binds: [] };
    const ps = srcNames(d).map((x) => name_local(fx, x));
    headParams(d, ps);
    const mine: Def = { ...headOf(d), params: headOf(d).params.map((p, j) => ({ ...p, v: fresh(C.UNIT, ps[j]!, p.v.ty) })) };
    armParams.push(mine.params);
    const node = bodyOf(d, fx, loopArmValuesOnDemand(d), mine);
    bodies.push(node);
    if (process.env.BEND_EMIT_IR_CHECK) {
      // the arm's text also binds the parameters to the loop's slots, so the answers are compared
      const read = sx_parse(showArm(ps, node, loop.length));
      for (const p of ps) if (read.some((t) => sx_strict(t, p)) !== sx_strict(formOf(node), p)) die(`${Bend.name_key(d)}: the form of the body and its text differ on whether ${p} is always evaluated`);
    }
  });

  // the def's body: the loop entered at its own arm with its own parameters
  const whole: Extract<Node, { $: "Loop" }> = { $: "Loop", arms: loop.map((_, i) => ({ params: armParams[i]!, body: bodies[i]! })), entry: loop.indexOf(k), inits: head.params.map((p) => ref(p.v)), ty: head.ret };

  head.body = whole;
  defClTypes(head);
  return true;
}
