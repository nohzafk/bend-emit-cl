;;; sbcl --script bench.lisp FASL ADAPTER REPS INPUT
;;; The adapter defines BENCHMARK (reps input-path) and calls TIMED per op.
(defun us ()
  (round (get-internal-real-time)
         (/ internal-time-units-per-second 1000000)))

(defun timed (name reps prepare op check)
  (sb-ext:gc :full t)
  (dotimes (i reps)
    (let* ((input (funcall prepare))
           (c0 (sb-ext:get-bytes-consed))
           (t0 (us))
           (result (funcall op input))
           (t1 (us))
           (bytes (- (sb-ext:get-bytes-consed) c0)))
      (format t "~a~c~d~c~a~c~d~%" name #\Tab (- t1 t0) #\Tab
              (funcall check result) #\Tab bytes))))

(destructuring-bind (fasl adapter reps input) (cdr sb-ext:*posix-argv*)
  (load fasl)
  (load adapter)
  (funcall (symbol-function 'benchmark) (parse-integer reps) input))
