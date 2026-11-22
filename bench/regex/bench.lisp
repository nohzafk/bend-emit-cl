;;; sbcl --script bench.lisp bend FASL SPEC
;;; sbcl --script bench.lisp ppcre CL-PPCRE-DIR FASL-DIR SPEC
;;; Times the emitted rx core (bend) or cl-ppcre on each row of SPEC, as
;;; bench.bend does for the Bend builds, and prints "BEST-MS TAB RESULT" per row.
;;; A SPEC row is "one TAB KIND TAB REPS TAB FILE TAB PATTERN" or
;;; "cases TAB SET TAB REPS TAB FILE TAB PPCRE". cl-ppcre compiles the pattern
;;; inside each call, as rx.bend does; it has no Bytes calls, so scanb rows and
;;; the "all" case set print "-", as do case rows whose PPCRE is not "ppcre".
(setf sb-impl::*default-external-format* :utf-8)
(defvar *args* (cdr sb-ext:*posix-argv*))
(defvar *lane* (pop *args*))

(if (string= *lane* "bend")
    (load (pop *args*))
    (let ((libs (pop *args*)) (fasl (pop *args*)))
      (require :asdf)
      (funcall (intern "INITIALIZE-OUTPUT-TRANSLATIONS" "ASDF")
               `(:output-translations (t (,fasl :**/ :*.*.*)) :ignore-inherited-configuration))
      (dolist (d (directory (concatenate 'string libs "dists/*/software/*/")))
        (push d (symbol-value (intern "*CENTRAL-REGISTRY*" "ASDF"))))
      (let ((*standard-output* (make-broadcast-stream))
            (*error-output* (make-broadcast-stream)))
        (funcall (intern "LOAD-SYSTEM" "ASDF") :cl-ppcre))))

(defun slurp (p)
  (with-open-file (s p :external-format :utf-8)
    (let* ((str (make-string (file-length s))) (n (read-sequence str s))) (subseq str 0 n))))
(defun octets (s) (map 'string #'code-char (sb-ext:string-to-octets s :external-format :utf-8)))
(defun split-tabs (l)
  (loop for start = 0 then (1+ tab)
        for tab = (position #\Tab l :start start)
        collect (subseq l start tab) while tab))
(defun ms (t0) (/ (- (get-internal-real-time) t0) (/ internal-time-units-per-second 1000.0)))

;; cl-ppcre's answers in rx.bend's form: "start:end," per group, "-," for a
;; group that took no part, N for no match, E for a pattern it rejects.
(defun ppcre-scan (pat txt)
  (handler-case
      (multiple-value-bind (s e rs re)
          (funcall (intern "SCAN" "CL-PPCRE") (funcall (intern "CREATE-SCANNER" "CL-PPCRE") pat) txt)
        (if s
            (with-output-to-string (o)
              (format o "~a:~a," s e)
              (loop for a across rs for b across re
                    do (if a (format o "~a:~a," a b) (format o "-,"))))
            "N"))
    (error () "E")))
(defun ppcre-hit (pat txt)
  (handler-case
      (if (funcall (intern "SCAN" "CL-PPCRE") (funcall (intern "CREATE-SCANNER" "CL-PPCRE") pat) txt) "T" "F")
    (error () "E")))

(defun bend-fn (name) (symbol-function (find-symbol name "BEND.RX")))

;; The function for a KIND, or nil when the lane has none.
(defun kind-fn (kind)
  (if (string= *lane* "bend")
      (bend-fn (string-upcase kind))
      (cond ((string= kind "scan") #'ppcre-scan)
            ((string= kind "hit") #'ppcre-hit))))

(defun best-of (reps thunk)
  (sb-ext:gc :full t)
  (let ((best nil) (res nil))
    (dotimes (i reps)
      (let ((t0 (get-internal-real-time)))
        (setf res (funcall thunk))
        (let ((d (ms t0))) (when (or (null best) (< d best)) (setf best d)))))
    (values best res)))

(defun row-one (kind reps file pat)
  (let ((fn (kind-fn kind)))
    (if (null fn)
        (values nil "-")
        (let* ((raw (slurp file)) (txt (if (string= kind "scanb") (octets raw) raw)))
          (best-of reps (lambda () (funcall fn pat txt)))))))

(defun row-cases (set reps file ppcre-ok)
  (let* ((all (string= set "all"))
         (cases (with-open-file (s file :external-format :utf-8)
                  (loop for l = (read-line s nil) while l
                        collect (let* ((tab (position #\Tab l)) (txt (subseq l (1+ tab))))
                                  (list (subseq l 0 tab) txt (octets txt)))))))
    (cond
      ((and (string= *lane* "ppcre") (or all (not ppcre-ok))) (values nil "-"))
      ((string= *lane* "ppcre")
       (best-of reps (lambda ()
                       (let ((sum 0))
                         (dolist (c cases sum)
                           (incf sum (+ (length (ppcre-scan (first c) (second c)))
                                        (length (ppcre-hit (first c) (second c))))))))))
      (t
       (let ((scan (bend-fn "SCAN")) (scanb (bend-fn "SCANB")) (hit (bend-fn "HIT")) (hitb (bend-fn "HITB")))
         (best-of reps (lambda ()
                         (let ((sum 0))
                           (dolist (c cases sum)
                             (destructuring-bind (pat txt oct) c
                               (incf sum (+ (length (funcall scan pat txt)) (length (funcall hit pat txt))))
                               (when all
                                 (incf sum (+ (length (funcall scanb pat oct))
                                              (length (funcall hitb pat oct)))))))))))))))

(let ((out (sb-sys:make-fd-stream 1 :output t :external-format :utf-8 :buffering :line)))
  (with-open-file (spec (first *args*) :external-format :utf-8)
    (loop for l = (read-line spec nil) while l do
      (let ((f (split-tabs l)))
        (multiple-value-bind (best res)
            (if (string= (first f) "one")
                (row-one (second f) (parse-integer (third f)) (fourth f) (fifth f))
                (row-cases (second f) (parse-integer (third f)) (fourth f) (equal (fifth f) "ppcre")))
          (format out "~a~c~a~%" (if best (format nil "~,1f" best) "-") #\Tab res)))))
  (finish-output out))
