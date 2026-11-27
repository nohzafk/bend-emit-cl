;;;; Compile and load every module of a generated directory in this image, and write what
;;;; the compiler said about each. score-notes.sh runs this file and sets:
;;;;   SCORE_GEN   the directory that holds ORDER and each module's Lisp
;;;;   SCORE_TEMP  a scratch directory with an empty fasl/ in it; this file writes there
;;;;               table (one row per module), raw (one row per note), and on a failure
;;;;               failed-module and failed-reason
;;;;   SCORE_POLICY  file: each module compiles under the policy its file declares;
;;;;                 speed3: (optimize (speed 3) (safety 1) (debug 0)) is proclaimed first
;;;; No condition is muffled.

(defvar *gen* (sb-ext:posix-getenv "SCORE_GEN"))
(defvar *temp* (sb-ext:posix-getenv "SCORE_TEMP"))
(when (equal (sb-ext:posix-getenv "SCORE_POLICY") "speed3")
  (proclaim '(optimize (speed 3) (safety 1) (debug 0))))

(defun module-ids ()
  (with-open-file (in (format nil "~a/ORDER" *gen*))
    (loop for id = (read-line in nil) while id
          unless (string= id "") collect id)))

(defun one-line (text)
  "TEXT with each run of whitespace as one space, and none at its ends."
  (with-output-to-string (out)
    (let ((gap nil) (started nil))
      (loop for ch across text
            do (cond ((member ch '(#\Space #\Tab #\Newline #\Return)) (setf gap started))
                     (t (when gap (write-char #\Space out))
                        (write-char ch out)
                        (setf gap nil started t)))))))

(defun note-place ()
  "The top-level function the compiler is in, as it prints it after '; in: DEFUN', or the empty string."
  (let* ((context (ignore-errors (sb-c::find-error-context nil)))
         (forms (and context (sb-c::compiler-error-context-context context)))
         (form (find-if (lambda (f) (and (consp f) (consp (rest f)) (symbolp (first f))
                                              (member (symbol-name (first f)) '("DEFUN" "DEFBEND") :test #'string=)))
                        forms :from-end t)))
    (if form (one-line (princ-to-string (if (and (string= (symbol-name (first form)) "DEFBEND")
                                              (consp (second form)))
                                         (first (second form))
                                         (second form)))) "")))

(defun fail (id reason)
  (with-open-file (out (format nil "~a/failed-module" *temp*) :direction :output :if-exists :supersede)
    (write-line id out))
  (with-open-file (out (format nil "~a/failed-reason" *temp*) :direction :output :if-exists :supersede)
    (write-line (one-line reason) out))
  (sb-ext:exit :code 1 :abort t))

(defun score-module (id index)
  "Compile and load module ID. Returns its row (id seconds fasl-bytes notes warnings) and its notes, each (id place text)."
  (let ((source (format nil "~a/~a.lisp" *gen* id))
        (target (format nil "~a/fasl/~6,'0d.fasl" *temp* index))
        (notes '()) (warnings 0) (fasl nil) (failure nil)
        (start (get-internal-real-time)))
    (handler-case
        (handler-bind ((sb-ext:compiler-note
                         (lambda (c) (push (list id (note-place) (one-line (princ-to-string c))) notes)))
                       (warning (lambda (c) (declare (ignore c)) (incf warnings))))
          (multiple-value-bind (output warned failed) (compile-file source :output-file target)
            (declare (ignore warned))
            (setf fasl output failure failed)))
      (error (e) (fail id (princ-to-string e))))
    (let ((seconds (/ (- (get-internal-real-time) start) (float internal-time-units-per-second 1d0))))
      (cond ((or (null fasl) (not (probe-file fasl))) (fail id "compile-file produced no fasl"))
            (failure (fail id "compile-file reported failure")))
      (handler-case (load fasl)
        (error (e) (fail id (princ-to-string e))))
      (values (list id seconds
                    (with-open-file (in fasl :element-type '(unsigned-byte 8)) (file-length in))
                    (length notes) warnings)
              (nreverse notes)))))

(let ((rows '()) (raw '()))
  (loop for id in (module-ids) for index from 0
        do (multiple-value-bind (row notes) (score-module id index)
             (push row rows)
             (setf raw (nconc raw notes))))
  (setf rows (nreverse rows))
  (with-open-file (out (format nil "~a/table" *temp*) :direction :output :if-exists :supersede)
    (format out "module~Ccompile_s~Cfasl_bytes~Cnotes~Cwarnings~%" #\Tab #\Tab #\Tab #\Tab)
    (flet ((row (id seconds bytes notes warnings)
             (format out "~a~C~,3f~C~d~C~d~C~d~%" id #\Tab seconds #\Tab bytes #\Tab notes #\Tab warnings)))
      (dolist (r rows) (apply #'row r))
      (row "TOTAL" (reduce #'+ rows :key #'second) (reduce #'+ rows :key #'third)
           (reduce #'+ rows :key #'fourth) (reduce #'+ rows :key #'fifth))))
  (with-open-file (out (format nil "~a/raw" *temp*) :direction :output :if-exists :supersede)
    (format out "module~Cwhere~Cnote~%" #\Tab #\Tab)
    (dolist (n raw) (format out "~a~C~a~C~a~%" (first n) #\Tab (second n) #\Tab (third n)))))
