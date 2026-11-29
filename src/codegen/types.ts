import { C } from "../context.ts";
import { die, type Name } from "../emit-support.ts";
import { ctr_live, tld_of } from "../frontend/terms.ts";
import { clSlotDefault } from "../lower/arena.ts";
import { clTypeOf } from "../lower/emit.ts";
import { headOf, isBaseMaybe, isEnumAdt, reachTy } from "../lower/heads.ts";
import { CL_OPTIMIZED } from "./templates.ts";
import { RUNTIME_BUILTINS, WORDS } from "../lower/intrinsics.ts";
import { clSlotSym, ctorName, isBuiltinCtr, slotDeclared, typeName } from "./naming.ts";

export function typeForms(
  at: string | null,
  adts: Name[],
  rootOuts: Name[],
  registerSym: (s: string) => void,
  registerFun: (s: string) => void,
) {
  // Emit defstructs and sum-type deftypes for all used non-native ADTs
  const structLines: string[] = [];
  const deftypeLines: string[] = [];
  const emittedTags = new Set<string>();
  const usedAdts = new Set<Name>(at === null ? C.FL.usedAdts : adts);

  // First pass over used constructors: collect all parent ADTs so all their
  // constructors are emitted before `(deftype <adt> '(or ...))`.
  for (const ck of at === null ? C.FL.usedCtrs : []) {
    const ctr = C.FL.book.ctrs[ck];
    if (ctr && !CL_OPTIMIZED[ctr.f] && !WORDS[ctr.f] && !RUNTIME_BUILTINS.has(ctr.f)) {
      usedAdts.add(ctr.f);
    }
  }
  // The types a host needs for the arguments and results of the public functions, after those the code uses.
  // With interfaces each module defines its own types, and a type of another module is not looked up for this.
  for (const k of at !== null ? [] : rootOuts) {
    const h = headOf(k);
    for (const p of h.params) reachTy(p.v.ty);
    reachTy(h.ret);
  }
  if (at === null) {
    for (const k of C.FL.usedAdts) usedAdts.add(k);
    for (const k of [...usedAdts]) reachTy({ k: "adt", id: k, args: [] });
    for (const k of C.FL.usedAdts) usedAdts.add(k);
  }
  const ctrs = at === null ? C.FL.usedCtrs : new Set<Name>();
  for (const adtName of usedAdts) {
    const adt = tld_of(adtName);
    if (adt?.$ === "ADT") {
      for (const c of adt.c) ctrs.add(c.k);
    }
  }

  const enumLines: string[] = [];
  for (const adtName of usedAdts) {
    if (!isEnumAdt(adtName)) continue;
    const adt = tld_of(adtName);
    if (adt?.$ !== "ADT") continue;
    const ctrSyms: string[] = [];
    adt.c.forEach((c, i) => {
      emittedTags.add(c.k);
      const sym = ctorName(c.k);
      ctrSyms.push(sym);
      enumLines.push(
        `(deftype ${sym} () '(eql ${i}))`,
        `(declaim (type ${sym} +${sym}+))`,
        `(sb-ext:define-load-time-global +${sym}+ ${i})`,
        `(declaim (inline make-${sym} ${sym}-p))`,
        `(declaim (ftype (function () (values ${sym} &optional)) make-${sym}))`,
        `(declaim (ftype (function (t) (values boolean &optional)) ${sym}-p))`,
        `(defun make-${sym} () ${i})`,
        `(defun ${sym}-p (x) (eql x ${i}))`,
      );
      registerSym(sym);
      registerFun(`make-${sym}`);
      registerFun(`${sym}-p`);
      registerSym(`+${sym}+`);
    });
    const adtSym = typeName(adtName);
    if (!ctrSyms.includes(adtSym)) {
      enumLines.push(`(deftype ${adtSym} () '(integer 0 ${adt.c.length - 1}))`);
      registerSym(adtSym);
    }
  }

  for (const ck of ctrs) {
    if (isBuiltinCtr(ck) || emittedTags.has(ck)) continue;
    if ((ck === "None" || ck === "Some") && isBaseMaybe(C.FL.book.ctrs[ck]?.f ?? "")) {
      emittedTags.add("None");
      emittedTags.add("Some");
      const noneSym = ctorName("None");
      const someSym = ctorName("Some");
      structLines.push(
        `(defstruct (${noneSym} (:constructor make-${noneSym} ()) (:copier nil)))`,
        `#+sbcl (declaim (sb-ext:freeze-type ${noneSym}))`,
        `(declaim (type ${noneSym} +${noneSym}+))`,
        `(sb-ext:define-load-time-global +${noneSym}+ (make-${noneSym}))`,
        `(declaim (inline $make-some-box make-${someSym} ${someSym}-p ${someSym}-value))`,
        `(defstruct ($some-box (:constructor $make-some-box (value)) (:copier nil))\n  (value nil :read-only t))`,
        `#+sbcl (declaim (sb-ext:freeze-type $some-box))`,
        `(deftype ${someSym} () '(not ${noneSym}))`,
        `(declaim (ftype (function (t) (values ${someSym} &optional)) make-${someSym}))`,
        `(declaim (ftype (function (t) (values boolean &optional)) ${someSym}-p))`,
        `(declaim (ftype (function (t) (values t &optional)) ${someSym}-value))`,
        `(defun make-${someSym} (value) (if (or (${noneSym}-p value) ($some-box-p value)) ($make-some-box value) value))`,
        `(defun ${someSym}-p (x) (not (${noneSym}-p x)))`,
        `(defun ${someSym}-value (x) (if ($some-box-p x) ($some-box-value x) x))`,
      );
      registerSym(noneSym);
      registerFun(`make-${noneSym}`);
      registerFun(`${noneSym}-p`);
      registerSym(`+${noneSym}+`);
      registerSym(someSym);
      registerFun(`make-${someSym}`);
      registerFun(`${someSym}-p`);
      registerFun(`${someSym}-value`);
      continue;
    }
    emittedTags.add(ck);

    const ctr = C.FL.book.ctrs[ck];
    const flds = ctr_live(ctr);
    const irFields = C.UNIT.ctors.get(ck)?.fields ?? [];
    const sym = ctorName(ck);
    const slots = flds.map(([, f, A], idx) => {
      const fty = irFields[idx]?.ty;
      return {
        name: clSlotSym(f),
        ty: clTypeOf(A, false),
        enumTy: Boolean(fty && fty.k === "adt" && isEnumAdt(fty.id)),
      };
    });


    if (slots.length === 0) {
      structLines.push(
        `(defstruct (${sym} (:constructor make-${sym} ()) (:copier nil)))`,
        `#+sbcl (declaim (sb-ext:freeze-type ${sym}))`,
        `(declaim (type ${sym} +${sym}+))`,
        `(sb-ext:define-load-time-global +${sym}+ (make-${sym}))`,
      );
      registerSym(sym);
      registerFun(`make-${sym}`);
      registerFun(`${sym}-p`);
      registerSym(`+${sym}+`);
    } else {

      const slotNames = slots.map((s) => s.name);
      const twice = slotNames.findIndex((s, i) => slotNames.indexOf(s) !== i);
      if (twice >= 0) {
        const same = flds.filter(([, f]) => clSlotSym(f) === slotNames[twice]).map(([, f]) => f);
        die(`constructor ${ck}: fields ${same.join(" and ")} get one slot name, ${slotNames[twice]} (a Lisp symbol does not tell upper case from lower); rename one`);
      }
      const slotDefs = slots
        .map((s) => {
          // Only attach :type when the default initform satisfies the type or when
          // the type is a built-in scalar/list/string type.
          const init = s.enumTy ? "0" : clSlotDefault(s.ty);
          const typeSpec = s.enumTy || slotDeclared(s.ty) ? ` :type ${s.ty}` : "";
          return `  (${s.name} ${init}${typeSpec}${C.REUSED.has(ck) ? "" : " :read-only t"})`;
        })
        .join("\n");
      // SBCL calls a structure's constructor out of line unless it is declared inline.
      structLines.push(
        `(declaim (inline make-${sym}))`,
        `(defstruct (${sym} (:constructor make-${sym} (${slotNames.join(" ")})) (:copier nil))\n${slotDefs})`,
        `#+sbcl (declaim (sb-ext:freeze-type ${sym}))`,
      );
      registerSym(sym);
      registerFun(`make-${sym}`);
      registerFun(`${sym}-p`);
      for (const s of slots) registerFun(`${sym}-${s.name}`);
    }
  }

  for (const adtName of usedAdts) {
    if (isEnumAdt(adtName)) continue;
    const adt = tld_of(adtName);
    if (adt?.$ !== "ADT" || adt.c.length === 0) continue;
    const adtSym = typeName(adtName);
    const ctrSyms = adt.c.map((c) => ctorName(c.k));
    if (!ctrSyms.includes(adtSym)) {
      deftypeLines.push(`(deftype ${adtSym} () '(or ${ctrSyms.join(" ")}))`);
      registerSym(adtSym);
    }
  }
  return { structLines: [...enumLines, ...structLines], deftypeLines, emittedTags, usedAdts };
}
