;; sbcl --script rope-race.lisp <runtime.lisp>
;; Threads read concatenations that no thread has flattened yet, 3000 times over: a rope, its
;; left child, and a second rope that shares that child; some read the first character before
;; the string. Prints "rounds R threads T errors E wrong W": E reads that signalled, W that gave
;; another character or string than the pieces in order. Exit 1 unless both are 0.
(let ((*error-output* (make-broadcast-stream)))
  (load (compile-file (second sb-ext:*posix-argv*))))
(in-package :bend.runtime)
(defun str (s) (coerce s '(simple-array character (*))))
(defun pieces (tag n) (loop for i below n collect (format nil "~a~36r-piece-~d-" tag i i)))
(defun text (ps) (apply #'concatenate 'string ps))
(defun build (n)
  ;; l is a left chain, r a right chain of other pieces; rope is both, other shares l
  (let* ((lp (pieces "l" n)) (rp (pieces "r" n))
         (l (reduce (lambda (acc p) (bstr-append acc (str p))) (cdr lp) :initial-value (str (car lp))))
         (r (reduce (lambda (acc p) (bstr-append (str p) acc)) (reverse (butlast rp)) :initial-value (str (car (last rp))))))
    (list (cons (bstr-append l r) (concatenate 'string (text lp) (text rp)))
          (cons l (text lp))
          (cons (bstr-append l (str "-tail")) (concatenate 'string (text lp) "-tail")))))
(defun run (threads rounds)
  (let ((errors 0) (wrong 0) (lock (sb-thread:make-mutex)))
    (dotimes (round rounds)
      (let* ((ropes (build 200))
             (gate (sb-thread:make-semaphore))
             (ts (loop for i below threads collect
                   (let ((i i))
                     (sb-thread:make-thread
                      (lambda ()
                        (sb-thread:wait-on-semaphore gate)
                        (handler-case
                            (destructuring-bind (rope . want) (nth (mod i 3) ropes)
                              (let* ((head (if (oddp (floor i 3)) (bstr-head rope) (char-code (char want 0))))
                                     (got (bstr->string rope)))
                                (unless (and (= head (char-code (char want 0))) (string= got want))
                                  (sb-thread:with-mutex (lock) (incf wrong)))))
                          (error (e) (sb-thread:with-mutex (lock) (when (zerop errors) (format t "first error: ~a~%" e)) (incf errors))))))))))
        (sb-thread:signal-semaphore gate threads)
        (mapc #'sb-thread:join-thread ts)))
    (format t "rounds ~d threads ~d errors ~d wrong ~d~%" rounds threads errors wrong)
    (sb-ext:exit :code (if (and (zerop errors) (zerop wrong)) 0 1) :abort t)))
(run 12 3000)
