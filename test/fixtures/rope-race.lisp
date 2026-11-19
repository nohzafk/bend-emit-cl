;; sbcl --script rope-race.lisp <runtime.lisp>
;; Threads read one concatenation that no thread has flattened yet, 3000 times over. Prints
;; "rounds R threads T errors E wrong W": E reads that signalled, W that gave another string
;; than the pieces in order. Exit 1 unless both are 0.
(let ((*error-output* (make-broadcast-stream)))
  (load (compile-file (second sb-ext:*posix-argv*))))
(in-package :bend.runtime)
(defun str (s) (coerce s '(simple-array character (*))))
(defun build (n)
  ;; a rope of n pieces, both shapes: left chain, right chain and balanced
  (let ((pieces (loop for i below n collect (format nil "~36r-piece-~d-" i i))))
    (let ((l (reduce (lambda (acc p) (bstr-append acc (str p))) (cdr pieces) :initial-value (str (car pieces))))
          (r (reduce (lambda (acc p) (bstr-append (str p) acc)) (reverse (butlast pieces)) :initial-value (str (car (last pieces))))))
      (values (bstr-append l r) (concatenate 'string (apply #'concatenate 'string pieces) (apply #'concatenate 'string pieces))))))
(defun run (threads rounds)
  (let ((errors 0) (wrong 0) (lock (sb-thread:make-mutex)))
    (dotimes (round rounds)
      (multiple-value-bind (rope want) (build 200)
        (let* ((gate (sb-thread:make-semaphore))
               (ts (loop for i below threads collect
                     (let ((i i))
                       (sb-thread:make-thread
                        (lambda ()
                          (sb-thread:wait-on-semaphore gate)
                          (handler-case
                              (let ((got (if (evenp i) (bstr->string rope) (progn (bstr-head rope) (bstr->string rope)))))
                                (unless (string= got want) (sb-thread:with-mutex (lock) (incf wrong))))
                            (error (e) (sb-thread:with-mutex (lock) (when (zerop errors) (format t "first error: ~a~%" e)) (incf errors))))))))))
          (sb-thread:signal-semaphore gate threads)
          (mapc #'sb-thread:join-thread ts))))
    (format t "rounds ~d threads ~d errors ~d wrong ~d~%" rounds threads errors wrong)
    (sb-ext:exit :code (if (and (zerop errors) (zerop wrong)) 0 1) :abort t)))
(run 12 3000)
