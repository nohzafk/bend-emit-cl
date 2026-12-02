;; Headless benchmark: 512x512 grid, one Margolus pass per frame.
;; sbcl --script bench.lisp  (after emitting out/sand.lisp)
(load (compile-file "out/sand.lisp"))
(in-package :cl-user)
(declaim (optimize (speed 3) (safety 0)))
(defconstant +w+ 512)
(defparameter *cells*
  (vector bend.sand:+empty+ bend.sand:+sand+ bend.sand:+water+ bend.sand:+lava+
          bend.sand:+steam+ bend.sand:+stone+ bend.sand:+wall+))
(declaim (type (unsigned-byte 32) *seed*))
(defparameter *seed* 2463534242)

(defmacro xorshift (s)
  `(progn (setf ,s (logand #xffffffff (logxor ,s (ash ,s 13))))
          (setf ,s (logxor ,s (ash ,s -17)))
          (setf ,s (logand #xffffffff (logxor ,s (ash ,s 5))))))

(defmacro def-frame (name stepper mv)
  `(defun ,name (g off)
     (declare (type (simple-array (unsigned-byte 8) (*)) g) (type fixnum off))
     (let ((cells *cells*) (s *seed*))
       (declare (type simple-vector cells) (type (unsigned-byte 32) s))
       (loop for y of-type fixnum from off below (1- +w+) by 2 do
         (loop for x of-type fixnum from off below (1- +w+) by 2 do
           (let* ((i (+ x (* y +w+))) (j (+ i +w+)))
             (declare (type fixnum i j))
             (xorshift s)
             ,(if mv
                  `(multiple-value-bind (a b c d)
                       (,stepper s (svref cells (aref g i)) (svref cells (aref g (1+ i)))
                                 (svref cells (aref g j)) (svref cells (aref g (1+ j))))
                     (setf (aref g i) (bend.sand::$code a) (aref g (1+ i)) (bend.sand::$code b)
                           (aref g j) (bend.sand::$code c) (aref g (1+ j)) (bend.sand::$code d)))
                  `(let ((blk (,stepper s (svref cells (aref g i)) (svref cells (aref g (1+ i)))
                                        (svref cells (aref g j)) (svref cells (aref g (1+ j))))))
                     (setf (aref g i) (bend.sand::$code (bend.sand::bend-block-tl blk))
                           (aref g (1+ i)) (bend.sand::$code (bend.sand::bend-block-tr blk))
                           (aref g j) (bend.sand::$code (bend.sand::bend-block-bl blk))
                           (aref g (1+ j)) (bend.sand::$code (bend.sand::bend-block-br blk))))))))
       (setf *seed* s))))

(def-frame frame-mv bend.sand::$step_block$mv t)
(def-frame frame-boxed bend.sand::$step_block nil)

(defun census (g)
  (let ((v (make-array 7 :initial-element 0)))
    (loop for c across g do (incf (aref v c)))
    v))
(defun elements (v)                     ; sand, h2o, rock, wall
  (list (aref v 1) (+ (aref v 2) (aref v 4)) (+ (aref v 3) (aref v 5)) (aref v 6)))

(defparameter *g* (make-array (* +w+ +w+) :element-type '(unsigned-byte 8)))
(dotimes (i (length *g*))
  (setf (aref *g* i) (let ((k (random 10))) (if (< k 7) k 0))))

(let ((e0 (elements (census *g*))))
  (format t "~&mv path:~%")
  (time (dotimes (k 600) (frame-mv *g* (logand k 1))))
  (format t "~&boxed path:~%")
  (time (dotimes (k 600) (frame-boxed *g* (logand k 1))))
  (format t "elements ~a -> ~a~%" e0 (elements (census *g*)))
  (format t "census ~a~%" (census *g*)))
