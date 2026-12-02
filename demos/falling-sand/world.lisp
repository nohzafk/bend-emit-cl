;; The world the proved core runs in: a 512x512 grid of cell bytes, the
;; Margolus sweep that calls step_block once per 2x2 block, the colours, the
;; brushes and the element ledger. Nothing here allocates per frame.
(defpackage :sand-demo
  (:use :cl)
  (:export #:start))
(in-package :sand-demo)

(declaim (optimize (speed 3) (safety 0)))

(defconstant +w+ 512)
(defconstant +n+ (* +w+ +w+))

;; Cell codes, as sand.bend's `code` numbers them.
(defconstant +empty+ 0) (defconstant +sand+ 1) (defconstant +water+ 2) (defconstant +lava+ 3)
(defconstant +steam+ 4) (defconstant +stone+ 5) (defconstant +wall+ 6)

(deftype grid () `(simple-array (unsigned-byte 8) (,+n+)))
(deftype pixels () `(simple-array (unsigned-byte 32) (,+n+)))

(declaim (type grid *grid*))
(defvar *grid* (make-array +n+ :element-type '(unsigned-byte 8)))

(declaim (type simple-vector *cells*))
(defvar *cells*
  (vector bend.sand:+empty+ bend.sand:+sand+ bend.sand:+water+ bend.sand:+lava+
          bend.sand:+steam+ bend.sand:+stone+ bend.sand:+wall+))

(declaim (type (unsigned-byte 32) *seed*))
(defvar *seed* 2463534242)
(declaim (type fixnum *frame*))
(defvar *frame* 0)

(defmacro xorshift (s)
  `(progn (setf ,s (logand #xffffffff (logxor ,s (ash ,s 13))))
          (setf ,s (logxor ,s (ash ,s -17)))
          (setf ,s (logand #xffffffff (logxor ,s (ash ,s 5))))))

;; One Margolus pass. MV picks the twin that returns the four cells as values;
;; otherwise the public step_block, which returns a Block struct per call.
(defmacro def-sweep (name mv)
  `(defun ,name (g offx offy)
     (declare (type grid g) (type fixnum offx offy))
     (let ((cells *cells*) (s *seed*))
       (declare (type (unsigned-byte 32) s))
       (loop for y of-type fixnum from offy below (1- +w+) by 2 do
         (loop for x of-type fixnum from offx below (1- +w+) by 2 do
           (let* ((i (+ x (* y +w+))) (j (+ i +w+)))
             (declare (type fixnum i j))
             (xorshift s)
             ,(if mv
                  `(multiple-value-bind (a b c d)
                       (bend.sand::$step_block$mv
                        s (svref cells (aref g i)) (svref cells (aref g (1+ i)))
                        (svref cells (aref g j)) (svref cells (aref g (1+ j))))
                     (setf (aref g i) (bend.sand::$code a) (aref g (1+ i)) (bend.sand::$code b)
                           (aref g j) (bend.sand::$code c) (aref g (1+ j)) (bend.sand::$code d)))
                  `(let ((blk (bend.sand::$step_block
                               s (svref cells (aref g i)) (svref cells (aref g (1+ i)))
                               (svref cells (aref g j)) (svref cells (aref g (1+ j))))))
                     (setf (aref g i) (bend.sand::$code (bend.sand::bend-block-tl blk))
                           (aref g (1+ i)) (bend.sand::$code (bend.sand::bend-block-tr blk))
                           (aref g j) (bend.sand::$code (bend.sand::bend-block-bl blk))
                           (aref g (1+ j)) (bend.sand::$code (bend.sand::bend-block-br blk))))))))
       (setf *seed* s))))

(def-sweep sweep-mv t)
(def-sweep sweep-boxed nil)

;; The lock the simulation thread holds while it changes the world outside a
;; sweep; work from other threads reaches the grid only through POST.
(defvar *lock* (sb-thread:make-mutex :name "frame"))
(defvar *pending* '() "Closures for the simulation thread, newest first.")

(defun post (fn)
  "Run FN on the simulation thread before its next frame."
  (sb-thread:with-mutex (*lock*) (push fn *pending*)))

(defun run-pending ()
  "Called by the simulation thread with *lock* held."
  (let ((fns (reverse *pending*)))
    (setf *pending* '())
    (dolist (f fns) (funcall (the function f)))))

(defvar *mv* t "True: the values twin. False: the boxed public entry ([U]).")

;; The block grid cycles through four offsets, (0,0) (1,0) (0,1) (1,1): x
;; changes every pass and y every second pass. A cell keeps its row for two
;; passes in a row, so a fluid moving along a surface keeps its direction.
(defun step-world ()
  (let ((offx (logand *frame* 1)) (offy (logand (ash *frame* -1) 1)))
    (if *mv* (sweep-mv *grid* offx offy) (sweep-boxed *grid* offx offy))
    (incf *frame*)))

;; ---------------------------------------------------------------------------
;; Elements: what the laws count. 0 sand, 1 water+steam, 2 lava+stone, 3 wall.

(declaim (type (simple-array fixnum (4)) *census* *ledger* *ledger-seen*))
(defvar *census* (make-array 4 :element-type 'fixnum :initial-element 0))
(defvar *ledger* (make-array 4 :element-type 'fixnum :initial-element 0)
  "What the counts must be: every cell a brush put in, minus every cell it replaced.")

(declaim (inline element-of))
(defun element-of (c)
  (declare (type (unsigned-byte 8) c))
  (case c (1 0) ((2 4) 1) ((3 5) 2) (6 3) (t -1)))

(defvar *ledger-seen* (make-array 4 :element-type 'fixnum :initial-element 0)
  "The ledger as it stood when the census was taken: the pair the HUD compares.
Brushes on the simulation thread move *ledger* while the window draws.")

(defun take-census ()
  (let ((g *grid*) (v *census*))
    (replace *ledger-seen* *ledger*)
    (fill v 0)
    (loop for c of-type (unsigned-byte 8) across g
          for e of-type fixnum = (element-of c)
          when (>= e 0) do (incf (aref v e)))))

;; ---------------------------------------------------------------------------
;; Brushes. Every write goes through put-cell, which keeps the ledger.

(declaim (inline put-cell))
(defun put-cell (i m)
  (declare (type fixnum i) (type (unsigned-byte 8) m))
  (let* ((g *grid*) (old (aref g i)) (eo (element-of old)) (en (element-of m)))
    (unless (= old m)
      (when (>= eo 0) (decf (aref *ledger* eo)))
      (when (>= en 0) (incf (aref *ledger* en)))
      (setf (aref g i) m))))

(defun paint (cx cy radius m)
  "Fill a disc. Loose materials are sprinkled into empty cells; solids and the
eraser (m = empty) cover everything."
  (declare (type fixnum cx cy radius) (type (unsigned-byte 8) m))
  (let ((s *seed*) (solid (or (= m +stone+) (= m +wall+) (= m +empty+))))
    (declare (type (unsigned-byte 32) s))
    (loop for y of-type fixnum from (max 0 (- cy radius)) to (min (1- +w+) (+ cy radius)) do
      (loop for x of-type fixnum from (max 0 (- cx radius)) to (min (1- +w+) (+ cx radius)) do
        (when (<= (+ (* (- x cx) (- x cx)) (* (- y cy) (- y cy))) (* radius radius))
          (let ((i (+ x (* y +w+))))
            (xorshift s)
            (cond (solid (put-cell i m))
                  ((and (= (aref *grid* i) +empty+) (< (logand s 7) 3)) (put-cell i m)))))))
    (setf *seed* s)))

(defun clear-world ()
  (dotimes (i +n+) (put-cell i +empty+)))

;; ---------------------------------------------------------------------------
;; Colours, ARGB.

(declaim (type (simple-array (unsigned-byte 32) (7)) *palette*))
(defvar *palette*
  (make-array 7 :element-type '(unsigned-byte 32)
                :initial-contents '(#xff101318 #xffd8b46a #xff2f6fd6 #xffff5a1a
                                    #xffc8d0dc #xff4a4a52 #xff7c8796)))
