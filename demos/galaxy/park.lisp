;; Act 4: park on the live stack. When a field signals an error mid-frame the
;; simulation thread does not unwind: it stops where the error was signalled,
;; inside FIELD-<NAME>, with its stack intact, and offers restarts. The page
;; keeps drawing the last frame it received under a PARKED banner. With SLY
;; connected the error opens SLY's debugger in Emacs; without it, Enter in the
;; page retries and Backspace turns the field off.
;;
;; RETRY-FRAME is exact: each frame starts from a snapshot of every particle,
;; so a retry puts the galaxy back to where the failed frame began and runs
;; that frame again with whatever fields are defined by then.
;; Load after dsl.lisp.
(in-package :galaxy)

(declaim (type f32v *snap-pos* *snap-vel*) (type fixnum *snap-n* *snap-frame*))
(defvar *snap-pos* (make-array (* 3 +max-n+) :element-type 'single-float))
(defvar *snap-vel* (make-array (* 3 +max-n+) :element-type 'single-float))
(defvar *snap-n* 0)
(defvar *snap-frame* 0)
(defvar *culprit* nil "The name of the field the parked frame failed in, if known.")

(defun snapshot (pos vel n frame-no)
  (declare (type f32v pos vel) (type fixnum n frame-no))
  (replace *snap-pos* pos :end2 (* 3 n))
  (replace *snap-vel* vel :end2 (* 3 n))
  (setf *snap-n* n *snap-frame* frame-no))

(defun restore (pos vel)
  (declare (type f32v pos vel))
  (replace pos *snap-pos* :end2 (* 3 *snap-n*))
  (replace vel *snap-vel* :end2 (* 3 *snap-n*)))

(defun in-box-count ()
  "How many particles of the snapshot have |x|, |y|, |z| <= 1."
  (let ((p *snap-pos*) (k 0))
    (dotimes (i *snap-n* k)
      (let ((j (* 3 i)))
        (when (and (<= -1.0 (aref p j) 1.0)
                   (<= -1.0 (aref p (+ j 1)) 1.0)
                   (<= -1.0 (aref p (+ j 2)) 1.0))
          (incf k))))))

(defun culprit ()
  "The field whose function is innermost on the stack."
  (let ((found nil))
    (sb-debug:map-backtrace
     (lambda (frame)
       (let ((name (sb-di:debug-fun-name (sb-di:frame-debug-fun frame))))
         (when (and (not found) name (symbolp name)
                    (eql 0 (search "FIELD-" (symbol-name name))))
           (setf found (find-symbol (subseq (symbol-name name) 6) :galaxy))))))
    found))

(defun sly-connected-p ()
  (let ((s (and (find-package "SLYNK") (find-symbol "*CONNECTIONS*" "SLYNK"))))
    (and s (boundp s) (symbol-value s) t)))

(defun send-park ()
  (galaxy-server:ws-send-text (format nil "parked~%~{~a~^~%~}" *parked*)))

(setf *on-hello* (lambda () (announce) (when *parked* (send-park))))

(defun park (condition)
  "The handler for an error in a frame. It runs where the error was signalled,
so nothing has unwound; it leaves only through a restart."
  (setf *culprit* (culprit)
        *park-choice* nil
        *parked* (list (format nil "PARKED ON LIVE STACK - frame #~:d" *snap-frame*)
                       (format nil "~a in field ~(~a~)" (type-of condition)
                               (or *culprit* "?"))
                       (format nil "~:d of ~:d particles intact in the box | ~a"
                               (in-box-count) *snap-n*
                               (if (sly-connected-p)
                                   "fix it in Emacs, then RETRY-FRAME"
                                   "Enter: retry, Backspace: drop the field"))))
  (send-park)
  (format t "~&~a: ~a~%  ~a~%" (first *parked*) (second *parked*) condition)
  (finish-output)
  (if (sly-connected-p)
      (invoke-debugger condition)
      (loop (let ((choice *park-choice*))
              (when choice (invoke-restart choice)))
            (when (quit-due-p) (invoke-restart 'pause))
            (sleep 0.02))))

(defun unpark ()
  (setf *parked* nil *park-choice* nil)
  (galaxy-server:ws-send-text "unparked"))

(defun step-guarded (pos vel n dt time frame-no)
  "Step every particle from a snapshot until the frame finishes or the galaxy
is paused. True if the frame was stepped."
  (declare (type f32v pos vel) (type fixnum n frame-no) (type single-float dt time))
  (snapshot pos vel n frame-no)
  (loop
    (restart-case
        (return (handler-bind ((error #'park))
                  (step-all pos vel n dt time)
                  t))
      (retry-frame ()
        :report (lambda (s) (format s "Put the galaxy back to frame #~:d and run it again." *snap-frame*))
        (restore pos vel) (unpark))
      (drop-field ()
        :report (lambda (s) (format s "Turn off the field ~(~a~), then run the frame again." *culprit*))
        :test (lambda (c) (declare (ignore c)) *culprit*)
        (drop *culprit*) (restore pos vel) (unpark))
      (pause ()
        :report "Put the galaxy back and pause it (space in the page resumes)."
        (restore pos vel) (unpark) (setf *paused* t) (return nil))
      ;; The thread's own ABORT would end the simulation; SLY's q lands here.
      (abort ()
        :report "Pause the galaxy (as PAUSE)."
        (restore pos vel) (unpark) (setf *paused* t) (return nil)))))
