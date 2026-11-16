;;;; sbcl --script bench.lisp <core.fasl> <core> <runs>
;;;; Times each workload of one core and prints one tab-separated line per
;;;; workload: name, calls, input chars, best ms, mean ms, heap MB per call,
;;;; arena MB per call, GC ms per run, output hash. run.sh calls this.

(setf sb-impl::*default-external-format* :utf-8)
(destructuring-bind (fasl core runs) (last sb-ext:*posix-argv* 3)
  (defparameter *fasl* fasl)
  (defparameter *core* core)
  (defparameter *runs* (parse-integer runs)))
(load (merge-pathnames "corpus.lisp" *load-truename*) :external-format :utf-8)
(load *fasl*)

;; The bytes each arena held when a call emptied it: a core emitted with
;; --arena runs each call in an arena and empties it on return, and
;; sb-ext:get-bytes-consed counts no arena allocation.
(defvar *arena-bytes* 0)
(sb-int:encapsulate 'sb-vm:rewind-arena 'bench
                    (lambda (f a)
                      (incf *arena-bytes* (sb-vm:arena-bytes-used a))
                      (funcall f a)))

(defun now-ms () (/ (get-internal-real-time) (/ internal-time-units-per-second 1000d0)))
(defun gc-ms () (/ sb-ext:*gc-run-time* (/ internal-time-units-per-second 1000d0)))

(defun run-workload (name fn inputs)
  (let ((calls (length inputs)) (outs nil)
        (best nil) (total 0d0) (heap 0) (arena 0) (gc 0d0))
    (setf outs (mapcar fn inputs))      ; one run to warm up
    (when (member "E" outs :test #'equal)
      (error "~a: the core could not parse ~d of ~d inputs" name (count "E" outs :test #'equal) calls))
    (sb-ext:gc :full t)
    (dotimes (i *runs*)
      (setf outs nil)
      (let ((b0 (sb-ext:get-bytes-consed)) (a0 *arena-bytes*) (g0 (gc-ms)) (t0 (now-ms)))
        (setf outs (mapcar fn inputs))
        (let ((dt (- (now-ms) t0)))
          (setf best (if best (min best dt) dt))
          (incf total dt)
          (incf gc (- (gc-ms) g0))
          (incf heap (- (sb-ext:get-bytes-consed) b0))
          (incf arena (- *arena-bytes* a0)))))
    (format t "~a	~d	~d	~,2f	~,2f	~,3f	~,3f	~,1f	~a~%"
            name calls (reduce #'+ inputs :key #'length)
            best (/ total *runs*)
            (/ heap *runs* calls 1d6) (/ arena *runs* calls 1d6)
            (/ gc *runs*) (outputs-hash outs))
    (finish-output)))

(let ((fn (core-function *core*)))
  (dolist (w (workloads *core*))
    (run-workload (car w) fn (cdr w))))
