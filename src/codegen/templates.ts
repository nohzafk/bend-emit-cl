// Common Lisp operation templates and their $0 through $9 substitutions.
import type { Name, Native } from "../emit-support.ts";
import { sx_parse, type Sx } from "./lisp-forms.ts";

export const CL_OPERATIONS: Record<string, string> = Object.setPrototypeOf(
  {
    u32_add: "(logand #xffffffff (+ $0 $1))",
    u32_sub: "(logand #xffffffff (- $0 $1))",
    u32_mul: "(logand #xffffffff (* $0 $1))",
    u32_and: "(logand $0 $1)",
    u32_or: "(logior $0 $1)",
    u32_xor: "(logxor $0 $1)",
    u32_is_eq: "(= $0 $1)",
    u32_is_ne: "(/= $0 $1)",
    u32_is_lt: "(< $0 $1)",
    u32_is_le: "(<= $0 $1)",
    u32_is_gt: "(> $0 $1)",
    u32_is_ge: "(>= $0 $1)",
    u32_div: "(if (= $1 0) 0 (values (truncate $0 $1)))",
    u32_mod: "(if (= $1 0) $0 (rem $0 $1))",
    u32_inc: "(logand #xffffffff (1+ $0))",
    u32_shl: "(logand #xffffffff (ash $0 1))",
    u32_shr: "(ash $0 -1)",
    u32_shln: "(if (>= $1 32) 0 (logand #xffffffff (ash $0 $1)))",
    u32_shrn: "(if (>= $1 32) 0 (ash $0 (- $1)))",
    u32_not: "(logand #xffffffff (lognot $0))",
    u32_is_zero: "(= $0 0)",
    u32_cmp: "(cmp-new $0 $1)",
    u32_to_f32: "(coerce $0 'single-float)",
    f32_from_nat: "(coerce $0 'single-float)",
    u32_to_nat: "$0",
    u32_from_nat: "(logand #xffffffff $0)",
    f32_add: "(f32-round (+ $0 $1))",
    f32_sub: "(f32-round (- $0 $1))",
    f32_mul: "(f32-round (* $0 $1))",
    f32_div: "(f32-round (f32-div $0 $1))",
    f32_neg: "(- $0)",
    f32_is_eq: "(f32-eq $0 $1)",
    f32_is_ne: "(f32-ne $0 $1)",
    f32_is_lt: "(f32-lt $0 $1)",
    f32_is_le: "(f32-le $0 $1)",
    f32_is_gt: "(f32-gt $0 $1)",
    f32_is_ge: "(f32-ge $0 $1)",
    f32_sqrt: "(f32-sqrt $0)",
    f32_exp: "(f32-round (exp $0))",
    f32_log: "(f32-log $0)",
    f32_log2: "(f32-log $0 2.0f0)",
    f32_log10: "(f32-log $0 10.0f0)",
    f32_sin: "(f32-round (sin $0))",
    f32_cos: "(f32-round (cos $0))",
    f32_tan: "(f32-round (tan $0))",
    f32_asin: "(f32-asin $0)",
    f32_acos: "(f32-acos $0)",
    f32_atan: "(f32-round (atan $0))",
    f32_sinh: "(f32-round (sinh $0))",
    f32_cosh: "(f32-round (cosh $0))",
    f32_tanh: "(f32-round (tanh $0))",
    f32_floor: "(f32-round (ffloor $0))",
    f32_ceil: "(f32-round (fceiling $0))",
    f32_trunc: "(f32-round (ftruncate $0))",
    f32_abs: "(abs $0)",
    f32_atan2: "(f32-round (atan $0 $1))",
    f32_pow: "(f32-pow $0 $1)",
    f32_mod: "(f32-mod $0 $1)",
    f32_to_u32: "(if (and (not (f32-nan-p $0)) (>= $0 1.0f0) (< $0 4294967296.0f0)) (values (floor $0)) 0)",
    f32_bits: "(f32-bits $0)",
    f32_show: "(f32-show $0)",
    f32_read: "__F32_READ__",
    nat_add: "(nat-chk (+ $0 $1))",
    nat_double: "(nat-chk (+ $0 $0))",
    nat_mul: "(nat-chk (* $0 $1))",
    nat_cmp: "(cmp-new $0 $1)",
    nat_sub: "(max 0 (- $0 $1))",
    nat_is_lt: "(< $0 $1)",
    nat_min: "(min $0 $1)",
    nat_max: "(max $0 $1)",
    nat_divmod: "(nat-divmod $0 $1)",
    bool_and: "(and $0 $1)",
    bool_or: "(or $0 $1)",
    bool_xor: "(if $0 (not $1) $1)",
    string_append: "(bstr-append $0 $1)",
    string_contains: "(bstr-contains $0 $1)",
    string_eq: "(bstr-eq $0 $1)",
    string_length: "(bstr-length $0)",
    char_to_u32: "$0",
    u32_to_char: "$0",
    list_reverse: "(reverse $0)",
    list_append: "(append $0 $1)",
    list_length: "(length $0)",
    array_new: "(array-new $0 $1)",
    array_set: "(array-set $0 $1 $2)",
    array_get: "(array-get $0 $1)",
    array_get_unchecked: "(array-get-unchecked $0 $1)",
    array_swap: "(array-swap $0 $1 $2)",
    array_size: "(make-tuple $0 (length $0))",
    array_clone: "(make-tuple $0 (copy-seq $0))",
  },
  null,
);

export const CL_OPTIMIZED: Record<Name, Native> = Object.setPrototypeOf(
  {
    Bool: {
      False: { intr: "nil", cond: "(not $0)" },
      True: { intr: "t", cond: "$0" },
    },
    List: {
      Nil: { intr: "nil", cond: "(null $0)" },
      Con: {
        intr: "(cons $0 $1)",
        elim: ["(car $0)", "(cdr $0)"],
        cond: "(consp $0)",
      },
    },
    U32: { U32: { intr: "(word-to-u32 $0)" } },
    F32: { F32: { intr: "(f32-from-bits (word-to-u32 $0))" } },
    Char: { Chr: { intr: "$0", elim: ["$0"], cond: "t" } },
    Array: {
      ALeaf: {
        intr: "(vector $0)",
        elim: ["(array-ref $0 0)"],
        cond: "(= (length $0) 1)",
      },
      ANode: {
        intr: "(array-node $0 $1)",
        elim: ["(subseq $0 0 (ash (length $0) -1))", "(subseq $0 (ash (length $0) -1))"],
        cond: "(/= (length $0) 1)",
      },
    },
    String: {
      SNil: { intr: '""', cond: "(bstr-empty-p $0)" },
      SCon: {
        intr: "(bstr-con $0 $1)",
        elim: ["(bstr-head $0)", "(bstr-tail $0)"],
        cond: "(not (bstr-empty-p $0))",
      },
    },
  } satisfies Record<Name, Native>,
  null,
);

// The operations that are no intrinsic of Bend's: the printer writes each as its own form.
export const P = {
  sbCon: ":sb-con",
  sbDone: ":sb-done",
  f32Read: ":f32-read-raw",
  natSub: ":-",
  toWord: ":u32-to-word",
  wordTail: ":wcon-tail",
  wordHead: ":wcon-head",
  bitsOf: ":f32-bits",
  lt: ":<",
  aref: ":aref",
  nil: ":nil",
  and: ":and",
  or: ":or",
  if: ":if",
  the: ":the",
  store: ":bstr-store",
  natAdd: ":nat-chk+",
  f32Bits: ":f32-from-bits",
  curSpan: ":bstr-span",
  idxEnd: ":idx>=",
  curHead: ":cur-head",
  idxNext: ":idx+1",
  curSlice: ":cur-slice",
  curLen: ":cur-len",
  treeAt: ":tree-at",
} as const;
// The operations that make a pair, as code that ends in values.
export const PAIR_VALUES: Record<string, (elem: string | undefined) => string> = {
  array_get: (elem) => (elem === "simple-vector" ? "(array-get-values-sv $0 $1)" : elem ? `(array-get-values-as ${elem} $0 $1)` : "(array-get-values $0 $1)"),
  array_get_unchecked: (elem) => (elem === "simple-vector" ? "(array-get-unchecked-values-sv $0 $1)" : elem ? `(array-get-unchecked-values-as ${elem} $0 $1)` : "(array-get-unchecked-values $0 $1)"),
  array_swap: (elem) => (elem === "simple-vector" ? "(array-swap-values-sv $0 $1 $2)" : elem ? `(array-swap-values-as ${elem} $0 $1 $2)` : "(array-swap-values $0 $1 $2)"),
  nat_divmod: () => "(let (($ga $0) ($gb $1)) (declare (type integer $ga $gb)) (if (= $gb 0) (values 0 $ga) (truncate $ga $gb)))",
};
// The Lisp of the operations on a cursor (pass/cursor.ts): its string $0, an index, its end.
export const CUR_FORMS: Record<string, string> = {
  // a buffer filled from the back (pass/loops.ts, toBuilder): a character put in front, and the string at the end
  [P.sbCon]: "(bsb-con $0 $1 $2)",
  [P.sbDone]: "(bsb-done $0 $1 $2)",
  [P.curSpan]: "(bstr-span $0)",
  [P.idxEnd]: "(>= (the fixnum $0) (the fixnum $1))",
  [P.curHead]: "(char-code (schar (the bend-str $0) (the fixnum $1)))",
  [P.idxNext]: "(the fixnum (1+ (the fixnum $0)))",
  [P.curLen]: "(the fixnum (max 0 (- (the fixnum $1) (the fixnum $0))))",
  // the interval of the key $1 in the vector of the intervals' starts $0, which starts at 0 (pass/tables.ts)
  [P.treeAt]:
    "(let ((tree-lo 0) (tree-hi (1- (length $0))) (tree-key $1)) (declare (type fixnum tree-lo tree-hi) (type (unsigned-byte 32) tree-key)) (loop (when (>= tree-lo tree-hi) (return tree-lo)) (let ((tree-mid (ash (+ tree-lo tree-hi 1) -1))) (if (<= (aref $0 tree-mid) tree-key) (setf tree-lo tree-mid) (setf tree-hi (1- tree-mid))))))",
  [P.curSlice]: '(let ((cur-i $1)) (declare (type fixnum cur-i)) (if (>= cur-i (the fixnum $2)) "" (make-bstr-slice $0 cur-i $2)))',
};

export function arrayElemTemplate(op: string, elem: string): string {
  switch (op) {
    case "array_new":
      return elem === "simple-vector" ? "(array-new $0 $1)" : `(array-new-as ${elem} $0 $1)`;
    case "array_set":
      return elem === "simple-vector" ? "(array-set-sv $0 $1 $2)" : `(array-set-as ${elem} $0 $1 $2)`;
    case "array_get":
      return elem === "simple-vector" ? "(array-get-sv $0 $1)" : `(array-get-as ${elem} $0 $1)`;
    case "array_get_unchecked":
      return elem === "simple-vector" ? "(array-get-unchecked-sv $0 $1)" : `(array-get-unchecked-as ${elem} $0 $1)`;
    case "array_swap":
      return elem === "simple-vector" ? "(array-swap-sv $0 $1 $2)" : `(array-swap-as ${elem} $0 $1 $2)`;
    default:
      return CL_OPERATIONS[op]!;
  }
}

const HOLE = /\$\d/;
const HOLES = new RegExp(HOLE, "g");

export function spliceText(t: string, xs: string[]): string {
  return t.replace(HOLES, (hole) => xs[Number(hole[1])]);
}

const TPL = new Map<string, Sx>();

export function spliceForm(t: string, xs: Sx[]): Sx {
  let tree = TPL.get(t);
  if (tree === undefined) {
    const read = sx_parse(t);
    if (read.length !== 1) throw new Error(`bend-emit-cl: the template ${t} is not one form`);
    TPL.set(t, (tree = undeclared(read[0]!)));
  }
  const fill = (f: Sx): Sx => {
    if (typeof f !== "string") return f.map(fill);
    const hole = HOLE.exec(f);
    if (hole?.[0] === f) return xs[Number(hole[0][1])]!;
    if (hole) throw new Error(`bend-emit-cl: the template ${t} has an argument inside the atom ${f}`);
    return f;
  };
  return fill(tree);
}

// A template's form less each (declare ...).
const undeclared = (f: Sx): Sx => (Array.isArray(f) ? f.filter((x) => !(Array.isArray(x) && x[0] === "declare")).map(undeclared) : f);
