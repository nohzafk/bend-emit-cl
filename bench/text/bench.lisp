;;; sbcl --script bench.lisp FASL ADAPTER REPS INPUT OP
;;; The adapter defines BENCHMARK (reps input-path) and calls TIMED per op.
;;; TIMED runs the op named OP and no other, and prints one line per timed call:
;;; op, microseconds, answer, heap bytes, GC microseconds, arena bytes.
(defvar *op*)

;; The bytes each arena held when a call emptied it: a core emitted with
;; --arena runs a call in an arena and empties it on return, and
;; sb-ext:get-bytes-consed counts no arena allocation.
(defvar *arena-bytes* 0)
(let ((rewind (find-symbol "REWIND-ARENA" "SB-VM"))
      (used (find-symbol "ARENA-BYTES-USED" "SB-VM")))
  (when (and rewind used (fboundp rewind))
    (sb-int:encapsulate rewind 'bench
                        (lambda (f a)
                          (incf *arena-bytes* (funcall used a))
                          (funcall f a)))))

(defun us (ticks)
  (round ticks (/ internal-time-units-per-second 1000000)))

;; One call that is not timed comes first: it pays for what only a first call pays.
(defun timed (name reps prepare op check)
  (unless (string= name *op*) (return-from timed nil))
  (funcall check (funcall op (funcall prepare)))
  (sb-ext:gc :full t)
  (dotimes (i reps)
    (let* ((input (funcall prepare))
           (a0 *arena-bytes*)
           (g0 sb-ext:*gc-run-time*)
           (c0 (sb-ext:get-bytes-consed))
           (t0 (get-internal-real-time))
           (result (funcall op input))
           (t1 (get-internal-real-time))
           (bytes (- (sb-ext:get-bytes-consed) c0))
           (gc (- sb-ext:*gc-run-time* g0))
           (arena (- *arena-bytes* a0)))
      (format t "~a~c~d~c~a~c~d~c~d~c~d~%" name #\Tab (us (- t1 t0)) #\Tab
              (funcall check result) #\Tab bytes #\Tab (us gc) #\Tab arena))))

(destructuring-bind (fasl adapter reps input op) (cdr sb-ext:*posix-argv*)
  (setf *op* op)
  (load fasl)
  (load adapter)
  (funcall (symbol-function 'benchmark) (parse-integer reps) input))
