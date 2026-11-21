;; sbcl --script thunk-share.lisp <thunk_share.lisp> <fasl directory>
;; Each round asks the emitted core for T closures that hold one delayed argument, and T threads
;; call one closure each, once. Prints "<name> rounds R threads T errors E wrong W" for the thunk
;; that fills a cell and for the one that sets an array: E calls that signalled, W that did not
;; answer 1. Exit 1 unless all are 0.
(let ((*error-output* (make-broadcast-stream)))
  (load (compile-file (second sb-ext:*posix-argv*) :output-file (merge-pathnames "thunk_share.fasl" (third sb-ext:*posix-argv*)))))
(defun race (name make threads rounds)
  (let ((wrong 0) (errors 0) (lock (sb-thread:make-mutex)))
    (dotimes (r rounds)
      (let* ((closures (funcall make threads))
             (got (make-array threads :initial-element nil))
             (gate (sb-thread:make-semaphore))
             (ts (loop for i below threads for c in closures collect
                   (let ((i i) (c c))
                     (sb-thread:make-thread
                      (lambda ()
                        (sb-thread:wait-on-semaphore gate)
                        (handler-case (setf (aref got i) (funcall c 0))
                          (error (e) (sb-thread:with-mutex (lock) (when (zerop errors) (format t "first error: ~a~%" e)) (incf errors))))))))))
        (sb-thread:signal-semaphore gate threads)
        (mapc #'sb-thread:join-thread ts)
        (loop for v across got do (unless (eql v 1) (incf wrong)))))
    (format t "~a rounds ~d threads ~d errors ~d wrong ~d~%" name rounds threads errors wrong)
    (and (zerop errors) (zerop wrong))))
(let ((a (race "cells" (lambda (n) (bend.thunk_share:cells 0 20000 n)) 8 300))
      (b (race "arrays" (lambda (n) (bend.thunk_share:arrays 20000 n)) 8 300)))
  (sb-ext:exit :code (if (and a b) 0 1) :abort t))
