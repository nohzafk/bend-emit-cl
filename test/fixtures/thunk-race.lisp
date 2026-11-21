;; sbcl --script thunk-race.lisp <runtime.lisp>
;; Threads force the same thunks at once, as the threads of a host do that call one closure which
;; holds a delayed argument. Prints "rounds R threads T thunks K errors E wrong W apart A": E forces
;; that signalled, W that gave another value than the thunk's, A thunks whose threads did not all
;; get one and the same object. Exit 1 unless all three are 0.
(let ((*error-output* (make-broadcast-stream)))
  (load (compile-file (second sb-ext:*posix-argv*))))
(in-package :bend.runtime)
(defun run (threads rounds thunks)
  (let ((errors 0) (wrong 0) (apart 0) (lock (sb-thread:make-mutex)))
    (dotimes (round rounds)
      (let* ((made (loop for k below thunks collect
                     (let ((k k))
                       ;; a fresh list each run: two runs of one thunk give two objects
                       (make-bthunk (lambda () (list round k (loop for i below (* 20 (mod k 7)) sum i)))))))
             (got (make-array (list threads thunks) :initial-element nil))
             (gate (sb-thread:make-semaphore))
             (ts (loop for i below threads collect
                   (let ((i i))
                     (sb-thread:make-thread
                      (lambda ()
                        (sb-thread:wait-on-semaphore gate)
                        (handler-case
                            (loop for th in (if (oddp i) (reverse made) made)
                                  for k = (position th made)
                                  do (let ((v (bforce th)))
                                       (setf (aref got i k) v)
                                       (unless (and (consp v) (eql (first v) round) (eql (second v) k))
                                         (sb-thread:with-mutex (lock) (incf wrong)))))
                          (error (e) (sb-thread:with-mutex (lock) (when (zerop errors) (format t "first error: ~a~%" e)) (incf errors))))))))))
        (sb-thread:signal-semaphore gate threads)
        (mapc #'sb-thread:join-thread ts)
        (dotimes (k thunks)
          (unless (loop for i from 1 below threads always (eq (aref got i k) (aref got 0 k)))
            (incf apart))
          (unless (eq (bforce (nth k made)) (aref got 0 k)) (incf apart)))))
    (format t "rounds ~d threads ~d thunks ~d errors ~d wrong ~d apart ~d~%" rounds threads thunks errors wrong apart)
    (sb-ext:exit :code (if (and (zerop errors) (zerop wrong) (zerop apart)) 0 1) :abort t)))
(run 12 2000 16)
