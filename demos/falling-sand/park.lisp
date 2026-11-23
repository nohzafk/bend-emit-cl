;; Act 4: park on the live stack. A frame that signals an error does not
;; unwind: the simulation thread stops where the error was signalled, inside
;; the failing shader, brush or scene, with its stack intact, and offers
;; restarts. The window keeps drawing the last finished picture under a PARKED
;; banner. With SLY connected the error opens SLY's debugger in Emacs; without
;; it, Enter in the window retries and Backspace skips.
;;
;; RETRY-FRAME is exact: each frame starts from a snapshot of the world (grid,
;; ledger, seed, frame number) and from the input collected for it (posted
;; closures, mouse paints), so a retry puts the world back to where the failed
;; frame began and runs that frame again with whatever is defined by then.
;;
;; No lock is held while a frame runs, so neither the window nor the REPL
;; waits on a parked frame.
(in-package :sand-demo)

;; ---------------------------------------------------------------------------
;; The snapshot. Copying into preallocated arrays: no allocation per frame.

(declaim (type grid *snap-grid*) (type (simple-array fixnum (4)) *snap-ledger*)
         (type (unsigned-byte 32) *snap-seed*) (type fixnum *snap-frame*))
(defvar *snap-grid* (make-array +n+ :element-type '(unsigned-byte 8)))
(defvar *snap-ledger* (make-array 4 :element-type 'fixnum :initial-element 0))
(defvar *snap-seed* 0)
(defvar *snap-frame* 0)

(defun snapshot ()
  (replace *snap-grid* *grid*)
  (replace *snap-ledger* *ledger*)
  (setf *snap-seed* *seed* *snap-frame* *frame*))

(defun restore ()
  (replace *grid* *snap-grid*)
  (replace *ledger* *snap-ledger*)
  (setf *seed* *snap-seed* *frame* *snap-frame*))

;; ---------------------------------------------------------------------------
;; The input of one frame, taken from the shared queues with *lock* held.

(defvar *frame-fns* '() "The posted closures this frame runs, oldest first.")
(declaim (type (simple-array fixnum (256)) *frame-paints*) (type fixnum *frame-npaints*))
(defvar *frame-paints* (make-array (* 4 +ring+) :element-type 'fixnum))
(defvar *frame-npaints* 0)

(defun collect-input ()
  "Move what was posted and painted since the last call into this frame's
input. Called with *lock* held; allocates only when something was posted."
  (when *pending*
    (setf *frame-fns* (append *frame-fns* (reverse *pending*)) *pending* '()))
  (loop until (= *ring-head* *ring-tail*) do
    (when (< *frame-npaints* +ring+)
      (replace *frame-paints* *ring* :start1 (* 4 *frame-npaints*)
                                     :start2 (* 4 *ring-head*) :end2 (* 4 (1+ *ring-head*)))
      (incf *frame-npaints*))
    (setf *ring-head* (mod (1+ *ring-head*) +ring+))))

(defun new-frame-input ()
  (sb-thread:with-mutex (*lock*)
    (setf *frame-fns* '() *frame-npaints* 0)
    (collect-input)))

(defun more-frame-input ()
  (sb-thread:with-mutex (*lock*) (collect-input)))

(defun apply-paints ()
  (dotimes (n *frame-npaints*)
    (let* ((k (* 4 n)) (m (aref *frame-paints* (+ k 2))) (custom *mouse-brush*))
      (if (and (< m 0) custom)
          (funcall (the function (third custom)) (aref *frame-paints* k) (aref *frame-paints* (+ k 1)))
          (paint (aref *frame-paints* k) (aref *frame-paints* (+ k 1))
                 (aref *frame-paints* (+ k 3)) (max 0 m))))))

;; ---------------------------------------------------------------------------
;; Parking.

;; *parked* and *park-choice* are in main.lisp: the window reads them.

(defun culprit ()
  "The innermost shader, brush or scene function on the stack."
  (let ((found nil))
    (sb-debug:map-backtrace
     (lambda (frame)
       (let ((name (sb-di:debug-fun-name (sb-di:frame-debug-fun frame))))
         (when (and (not found) name (symbolp name)
                    (some (lambda (p) (eql 0 (search p (symbol-name name))))
                          '("SHADER-" "BRUSH-" "SCENE-")))
           (setf found name)))))
    found))

(defun sly-connected-p ()
  (let ((s (and (find-package "SLYNK") (find-symbol "*CONNECTIONS*" "SLYNK"))))
    (and s (boundp s) (symbol-value s) t)))

(defun park (condition)
  "The handler for an error in a frame. It runs where the error was signalled,
so nothing has unwound; it leaves only through a restart."
  (let ((who (culprit))
        (grains (reduce #'+ *census* :end 3)))
    (setf *park-choice* nil
          *parked* (list (format nil "PARKED ON LIVE STACK - frame #~:d" *snap-frame*)
                         (format nil "~a in ~a" (type-of condition)
                                 (if who (string-downcase who) "the frame"))
                         (format nil "~:d grains intact | ~a" grains
                                 (if (sly-connected-p)
                                     "fix it in Emacs, then RETRY-FRAME"
                                     "Enter retry, Backspace skip"))))
    (format t "~&~a: ~a~%  ~a~%" (first *parked*) (second *parked*) condition)
    (finish-output)
    (if (sly-connected-p)
        (invoke-debugger condition)
        (loop (let ((choice *park-choice*))
                (when choice (invoke-restart choice)))
              (unless *running* (invoke-restart 'skip-frame))
              (sleep 0.02)))))

(defun unpark ()
  (setf *parked* nil *park-choice* nil)
  ;; The window kept ticking while the thread was parked: drop those ticks,
  ;; or the thread would run them as frames back to back.
  (loop while (sb-thread:try-semaphore *tick*)))

(defmacro with-frame-restarts (&body frame)
  "Run FRAME from a snapshot until it finishes or is skipped."
  `(progn
     (snapshot)
     (loop
       (restart-case
           (return (handler-bind ((error #'park)) ,@frame))
         (retry-frame ()
           :report (lambda (s) (format s "Put the world back to frame #~:d and run it again." *snap-frame*))
           (restore) (unpark) (more-frame-input))
         (use-classic-shader ()
           :report "Switch to the classic shader, then retry the frame."
           (use-shader 'classic) (restore) (unpark) (more-frame-input))
         (stop-emitters ()
           :report "Stop every emitter, then retry the frame."
           (setf *emitters* '()) (restore) (unpark) (more-frame-input))
         (skip-frame ()
           :report "Put the world back and drop this frame's input."
           (restore) (unpark) (return))
         ;; The thread's own ABORT would end the simulation thread; SLY's q
         ;; and a stray abort land here instead.
         (abort ()
           :report "Skip the frame (as SKIP-FRAME)."
           (restore) (unpark) (return))))))

;; ---------------------------------------------------------------------------
;; The simulation thread.

(defun run-frame ()
  "One frame: posted work, mouse paints, emitters, the sweeps, the census and
the shader. Everything it changes is either in the snapshot or rebuilt by it."
  (dolist (f *frame-fns*) (funcall (the function f)))
  (apply-paints)
  (unless *paused*
    (run-emitters)
    (let ((t0 (get-internal-real-time)))
      (dotimes (k *steps-per-frame*) (step-world))
      (setf *step-us* (- (get-internal-real-time) t0))))
  (take-census)
  (funcall (the function *shader*) *back*))

(defun simulate ()
  (loop while *running* do
    (sb-thread:wait-on-semaphore *tick*)
    (setf *time* (/ (float (- (get-internal-real-time) *t0*) 1f0)
                    #.(float internal-time-units-per-second 1f0)))
    (let ((b0 (sb-ext:get-bytes-consed)))
      (new-frame-input)
      (with-frame-restarts (run-frame))
      (setf *consed* (- (sb-ext:get-bytes-consed) b0)))
    (sb-thread:with-mutex (*lock*)
      (rotatef *front* *back*))))
