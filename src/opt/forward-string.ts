import { forceTypesOf } from "../lower/heads.ts";
// ---- Forward String: the runtime, and the last text passes ----
// The pass that makes a def a loop over a buffer is src/pass/loops.ts, on the IR; its loops are
// written by src/codegen/print-frames.ts. Here are the buffer's functions, which a file carries
// when one of its defs uses them, and the two passes that declare types in the emitted text.

export const FWD_RUNTIME_SYMBOLS = ["bfwd-grow", "bfwd-con", "bfwd-append", "bfwd-done"];

export const CL_FWD_RUNTIME = `
;; A function that puts characters and strings in front of a call to itself
;; (see the Forward String Pass in the emitter) writes them in order into a
;; buffer, fb below fp, and joins the buffer in front of the string the last
;; round returns. The buffer starts empty, so a call that writes nothing
;; allocates nothing and returns that string as it is; joined, the string goes
;; through bstr-store, as bsb-done does.
(declaim (inline bfwd-grow bfwd-con))
(defun bfwd-grow (fb fp n)
  (declare (type bend-str fb) (type fixnum fp n))
  (if (<= (the fixnum (+ fp n)) (length fb))
      fb
      (let ((nb (make-string (max 16 (* 2 (length fb)) (the fixnum (+ fp n))) :element-type 'character)))
        (declare (type bend-str nb))
        (cl:replace nb fb :end2 fp)
        nb)))

(defun bfwd-con (fb fp c)
  (declare (type bend-str fb) (type fixnum fp c))
  (let ((fb (bfwd-grow fb fp 1)))
    (declare (type bend-str fb))
    (setf (schar fb fp) (bchar c))
    (values fb (the fixnum (1+ fp)))))

(defun bfwd-append (fb fp s)
  (declare (type bend-str fb) (type fixnum fp))
  (multiple-value-bind (str start end) (bstr-span s)
    (declare (type bend-str str) (type fixnum start end))
    (let* ((n (- end start))
           (fb (bfwd-grow fb fp n)))
      (declare (type fixnum n) (type bend-str fb))
      (cl:replace fb str :start1 fp :start2 start :end2 end)
      (values fb (the fixnum (+ fp n))))))

(defun bfwd-done (fb fp s)
  (declare (type bend-str fb) (type fixnum fp))
  (if (= fp 0) s (bstr-append (subseq fb 0 fp) (bstr-store s))))
`.trim();

export const FWD_PROG = `(cl:prog ((\$fb "") (\$fp 0))\n`;

// A lazy parameter is read as (bforce p), whose result SBCL knows nothing of. This pass, the
// last, writes each such read as (the T (bforce p)), T the parameter's type. A function an
// earlier pass split off a defun (its name the defun's and a suffix after a second $) holds
// the same parameters under the same names.
export function forceTypesCl(defTexts: string[]): string[] {
  return defTexts.map((text) =>
    text
      .split(/(?=^\(defun )/m)
      .map((part) => {
        const name = /^\(defun (\S+) /.exec(part)?.[1];
        if (name === undefined) return part;
        const split = name.indexOf("$", 1);
        const types = forceTypesOf(name) ?? (split > 0 ? forceTypesOf(name.slice(0, split)) : undefined);
        if (types === undefined) return part;
        return part.replace(/\(bforce ([^()\s]+)\)/g, (whole, p: string) => {
          const ty = types.get(p);
          return ty === undefined || ty === null || ty === "t" ? whole : `(the ${ty} ${whole})`;
        });
      })
      .join(""),
  );
}

export function loopTypesCl(defTexts: string[]): string[] {
  const re = /\(declaim \(ftype \(function \(([^()]*)\) \(values [^\n]*\)\) (\S+)\)\)\n(?:\(declaim \(inline \S+\)\)\n)?\(defun (\S+) \(([^()]*)\)\n/g;
  return defTexts.map((text) => {
    if (!text.includes("(cl:go :loop)") || text.includes("($pc ")) return text;
    return text.replace(re, (whole, types: string, declared: string, name: string, params: string) => {
      const ts = types.split(/\s+/).filter(Boolean);
      const ps = params.split(/\s+/).filter(Boolean);
      if (declared !== name || ts.length !== ps.length) return whole;
      const decls = ps.flatMap((q, i) => (ts[i] === "t" ? [] : [`(type ${ts[i]} ${q})`]));
      return decls.length === 0 ? whole : `${whole}  (declare ${decls.join(" ")})\n`;
    });
  });
}

