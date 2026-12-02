;; Exhaustive falsifier: every 2x2 block (7^4) x every value of the 16 low
;; bits of r (the only bits sand.bend reads), checked against the laws'
;; own predicates, run through the emitted code.
;; sbcl --script exhaust.lisp [out-dir]
(let ((dir (or (second sb-ext:*posix-argv*) "out")))
  (load (compile-file (format nil "~a/sand.lisp" dir))))
(in-package :cl-user)
(defparameter *cells*
  (vector bend.sand:+empty+ bend.sand:+sand+ bend.sand:+water+ bend.sand:+lava+
          bend.sand:+steam+ bend.sand:+stone+ bend.sand:+wall+))
(defparameter *elements* (list bend.sand:+esand+ bend.sand:+eh2o+ bend.sand:+erock+))
(defun truthy (b) b)                    ; Bend's Bool is a CL generalized boolean
(defvar *fail* (make-hash-table))
(defun fail (law &rest args)
  (when (< (incf (gethash law *fail* 0)) 4)
    (format t "~&FAIL ~a ~{~a~^ ~}~%" law args)))
(let ((n 0))
  (dotimes (a 7) (dotimes (b 7) (dotimes (c 7) (dotimes (d 7)
    (let ((tl (svref *cells* a)) (tr (svref *cells* b)) (bl (svref *cells* c)) (br (svref *cells* d)))
      (dotimes (r 65536)
        (incf n)
        (let* ((in (bend.sand::make-bend-block tl tr bl br))
               (out (bend.sand::$step_block r tl tr bl br))
               (codes (list a b c d r)))
          (dolist (e *elements*)
            (unless (= (bend.sand::$tally e in) (bend.sand::$tally e out))
              (fail 'elements_kept e codes)))
          (unless (equalp (bend.sand::$walls in) (bend.sand::$walls out))
            (fail 'walls_stay codes))
          (when (< (bend.sand::$stones out) (bend.sand::$stones in))
            (fail 'stone_stays codes))
          (when (and (= a 1) (= c 0) (not (member b '(5 6))) (not (member d '(5 6)))
                     (not (bend.sand::sand-p (bend.sand::$bottom_left out))))
            (fail 'sand_falls_left codes))
          (when (and (= b 1) (= d 0) (not (member a '(5 6))) (not (member c '(5 6)))
                     (not (bend.sand::sand-p (bend.sand::$bottom_right out))))
            (fail 'sand_falls_right codes)))))))))
  (format t "~&~a instances; failures: ~a~%" n
          (loop for k being the hash-keys of *fail* using (hash-value v) collect (list k v))))
