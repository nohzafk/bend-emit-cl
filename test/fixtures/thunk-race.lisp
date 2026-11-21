;; sbcl --script thunk-race.lisp <runtime.lisp>
;; Threads force the same thunks at once, as the threads of a host do that call closures which
;; hold one delayed argument. Four lines:
;;   "rounds R threads T thunks K errors E wrong W apart A again G": E forces that signalled, W
;;   that gave another value than the thunk's, A thunks whose threads did not all get one and the
;;   same object, G thunks whose function did not run exactly once.
;;   "failing thunks K forces F signalled S again G": thunks whose function signals; S of the F
;;   forces signalled, the one after the threads included.
;;   "own signalled": a thunk whose function forces the thunk itself signals; it does not wait.
;;   "marker INTERNAL": the runtime's package does not export the marker of an unforced thunk.
;; Exit 1 unless E, W, A and both G are 0, S is F, and the last two lines are those.
(let ((*error-output* (make-broadcast-stream)))
  (load (compile-file (second sb-ext:*posix-argv*))))
(in-package :bend.runtime)
(defun race (threads thunks make each)
  ;; MAKE gives the thunk K; every thread forces every thunk and calls EACH with what happened
  (let* ((made (loop for k below thunks collect (funcall make k)))
         (gate (sb-thread:make-semaphore))
         (ts (loop for i below threads collect
               (let ((i i))
                 (sb-thread:make-thread
                  (lambda ()
                    (sb-thread:wait-on-semaphore gate)
                    (loop for th in (if (oddp i) (reverse made) made)
                          for k = (position th made)
                          do (funcall each i k (handler-case (cons t (bforce th)) (error (e) (cons nil e)))))))))))
    (sb-thread:signal-semaphore gate threads)
    (mapc #'sb-thread:join-thread ts)
    made))
(defun values-run (threads rounds thunks)
  (let ((errors 0) (wrong 0) (apart 0) (again 0) (lock (sb-thread:make-mutex)))
    (dotimes (round rounds)
      (let* ((runs (make-array thunks :initial-element 0 :element-type 'sb-ext:word))
             (got (make-array (list threads thunks) :initial-element nil))
             (made (race threads thunks
                         (lambda (k)
                           ;; a fresh list each run: two runs of one thunk give two objects
                           (make-bthunk (lambda ()
                                          (sb-ext:atomic-incf (aref runs k))
                                          (list round k (loop for i below (* 20 (mod k 7)) sum i)))))
                         (lambda (i k r)
                           (if (car r)
                               (let ((v (cdr r)))
                                 (setf (aref got i k) v)
                                 (unless (and (consp v) (eql (first v) round) (eql (second v) k))
                                   (sb-thread:with-mutex (lock) (incf wrong))))
                               (sb-thread:with-mutex (lock)
                                 (when (zerop errors) (format t "first error: ~a~%" (cdr r)))
                                 (incf errors)))))))
        (dotimes (k thunks)
          (unless (loop for i from 1 below threads always (eq (aref got i k) (aref got 0 k)))
            (incf apart))
          (unless (eq (bforce (nth k made)) (aref got 0 k)) (incf apart))
          (unless (eql (aref runs k) 1) (incf again)))))
    (format t "rounds ~d threads ~d thunks ~d errors ~d wrong ~d apart ~d again ~d~%" rounds threads thunks errors wrong apart again)
    (and (zerop errors) (zerop wrong) (zerop apart) (zerop again))))
(defun failing-run (threads rounds thunks)
  (let ((forces 0) (signalled 0) (again 0) (lock (sb-thread:make-mutex)))
    (dotimes (round rounds)
      (let* ((runs (make-array thunks :initial-element 0 :element-type 'sb-ext:word))
             (made (race threads thunks
                         (lambda (k)
                           (make-bthunk (lambda ()
                                          (sb-ext:atomic-incf (aref runs k))
                                          (loop for i below (* 20 (mod k 7)) sum i)
                                          (error "the function of thunk ~d" k))))
                         (lambda (i k r)
                           (declare (ignore i k))
                           (sb-thread:with-mutex (lock)
                             (incf forces)
                             (unless (car r) (incf signalled)))))))
        (dotimes (k thunks)
          (incf forces)
          (handler-case (bforce (nth k made)) (error () (incf signalled)))
          (unless (eql (aref runs k) 1) (incf again)))))
    (format t "failing thunks ~d forces ~d signalled ~d again ~d~%" (* rounds thunks) forces signalled again)
    (and (eql forces signalled) (zerop again))))
(defun own-run ()
  (let* ((th nil)
         (r (progn
              (setq th (make-bthunk (lambda () (bforce th))))
              (handler-case (progn (bforce th) "returned") (error () "signalled")))))
    (format t "own ~a~%" r)
    (equal r "signalled")))
(defun marker-run ()
  (let ((how (nth-value 1 (find-symbol "+UNFORCED+" :bend.runtime))))
    (format t "marker ~a~%" how)
    (eq how :internal)))
(let* ((a (values-run 12 2000 16))
       (b (failing-run 12 200 16))
       (c (own-run))
       (d (marker-run)))
  (sb-ext:exit :code (if (and a b c d) 0 1) :abort t))
