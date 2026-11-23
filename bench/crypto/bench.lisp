;;; sbcl --script bench.lisp bend FASL REPS OP SIZE
;;; sbcl --script bench.lisp ironclad LIBS-DIR FASL-DIR REPS OP SIZE
;;; Times op OP on SIZE bytes REPS times, as bench.bend does for the native
;;; build: the emitted cx core (bend), or Ironclad on the same bytes. Prints
;;; "OP TAB MICROSECONDS TAB DIGEST TAB BYTES-CONSED" per call. Ironclad has
;;; no BLAKE3; for it, the ironclad lane prints nothing.
(defvar *args* (cdr sb-ext:*posix-argv*))
(defvar *lane* (pop *args*))

(defun us () (round (get-internal-real-time) (/ internal-time-units-per-second 1000000)))

;; PREPARE makes the input of one call, OP is the call, CHECK turns its result
;; into the digest as hex. Only OP is timed.
(defun timed (name reps prepare op check)
  (sb-ext:gc :full t)
  (dotimes (i reps)
    (let* ((input (funcall prepare))
           (c0 (sb-ext:get-bytes-consed))
           (t0 (us))
           (result (funcall op input))
           (t1 (us))
           (bytes (- (sb-ext:get-bytes-consed) c0)))
      (format t "~a~c~d~c~a~c~d~%" name #\Tab (- t1 t0) #\Tab (funcall check result) #\Tab bytes))))

;; op: the input cx.bend builds for it, and the check that turns its digest into hex
(defparameter *bend-ops*
  '(("sha256" "INPUT-LIST" "CHECK-BYTES")
    ("sha256.packed" "INPUT-BE" "CHECK-BE8")
    ("sha512" "INPUT-LIST" "CHECK-BYTES")
    ("sha3_256" "INPUT-LIST" "CHECK-BYTES")
    ("blake2b" "INPUT-LE" "CHECK-LE16")
    ("blake2s" "INPUT-LE" "CHECK-LE8")
    ("blake3" "INPUT-LE" "CHECK-LE8")))

(defun bend-lane (fasl reps op size)
  (load fasl)
  (flet ((cx (name) (symbol-function (find-symbol name "BEND.CX"))))
    (destructuring-bind (input check) (or (cdr (assoc op *bend-ops* :test #'string=))
                                          (error "no op ~a" op))
      (let ((input (cx input)))
        (timed op reps (lambda () (funcall input size))
               (cx (concatenate 'string "OP-" (substitute #\- #\. (string-upcase op))))
               (cx check))))))

;; op: Ironclad's digest of the same algorithm
(defparameter *ironclad-ops*
  '(("sha256" . "SHA256") ("sha256.packed" . "SHA256") ("sha512" . "SHA512")
    ("sha3_256" . "SHA3/256") ("blake2b" . "BLAKE2") ("blake2s" . "BLAKE2S")))

(defun ironclad-lane (libs fasls reps op size)
  (let ((digest-name (cdr (assoc op *ironclad-ops* :test #'string=))))
    (unless digest-name (return-from ironclad-lane nil))
    (require :asdf)
    (funcall (intern "INITIALIZE-OUTPUT-TRANSLATIONS" "ASDF")
             `(:output-translations (t (,fasls :**/ :*.*.*)) :ignore-inherited-configuration))
    (dolist (d (directory (concatenate 'string libs "dists/*/software/*/")))
      (push d (symbol-value (intern "*CENTRAL-REGISTRY*" "ASDF"))))
    (let ((*standard-output* (make-broadcast-stream)) (*error-output* (make-broadcast-stream)))
      (funcall (intern "LOAD-SYSTEM" "ASDF") :ironclad))
    (let ((digest (symbol-function (find-symbol "DIGEST-SEQUENCE" "IRONCLAD")))
          (hex (symbol-function (find-symbol "BYTE-ARRAY-TO-HEX-STRING" "IRONCLAD")))
          (algorithm (intern digest-name "KEYWORD"))
          (bytes (make-array size :element-type '(unsigned-byte 8))))
      (dotimes (i size) (setf (aref bytes i) (mod i 251)))
      (timed op reps (lambda () bytes) (lambda (b) (funcall digest algorithm b)) hex))))

(cond ((string= *lane* "bend")
       (destructuring-bind (fasl reps op size) *args*
         (bend-lane fasl (parse-integer reps) op (parse-integer size))))
      ((string= *lane* "ironclad")
       (destructuring-bind (libs fasls reps op size) *args*
         (ironclad-lane libs fasls (parse-integer reps) op (parse-integer size))))
      (t (error "lane is bend or ironclad, not ~a" *lane*)))
(finish-output)
