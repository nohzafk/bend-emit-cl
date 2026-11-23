;; The world the window opens on: built from a seed, so every start differs and
;; a seed names a world again (SAND_SEED=<n> ./run.sh). The pieces are the same
;; every time: wall hills holding a big lava lake, a small lava lake and a water
;; lake, a hopper over each lake that drains into it (water over the lava, lava
;; over the water) from a short height, and two clouds of steam. The lakes boil
;; for a minute or two: steam rises, rains back and boils again, and the stone
;; the lava cools into sinks to the lake floor. Every write goes through
;; put-cell, so the ledger counts the scene as injected.
(in-package :sand-demo)

(declaim (type (unsigned-byte 32) *rng*))
(defvar *rng* 1 "The scene's own xorshift state; the sweep's *seed* is not touched.")
(defvar *scene-seed* 0 "The seed of the world on screen.")
(defvar *scene-name* nil "The named scene on screen, or NIL for a seeded random one.")
(defvar *first-seed* nil "Set from SAND_SEED by run.lisp; NIL draws one from the clock.")

(defun new-seed ()
  (logand #xffffffff (logxor (get-universal-time) (* 2654435761 (get-internal-real-time)))))

(defun rnd (n) "An integer in [0, N)." (xorshift *rng*) (mod *rng* n))
(defun rnd-in (lo hi) "An integer in [LO, HI]." (+ lo (rnd (1+ (- hi lo)))))

(defun put-at (x y m)
  (when (and (< -1 x +w+) (< -1 y +w+)) (put-cell (+ x (* y +w+)) m)))

(defun blob (cx cy r m &optional (density 8))
  "A disc of radius R; DENSITY eighths of its cells are written."
  (loop for y from (- cy r) to (+ cy r) do
    (loop for x from (- cx r) to (+ cx r) do
      (when (and (<= (+ (* (- x cx) (- x cx)) (* (- y cy) (- y cy))) (* r r))
                 (< (rnd 8) density))
        (put-at x y m)))))

(defun bar (x0 y0 x1 y1 &optional (thick 3) (m +wall+))
  "A straight bar of THICK x THICK squares from (X0,Y0) to (X1,Y1): no diagonal gaps."
  (let ((n (max 1 (abs (- x1 x0)) (abs (- y1 y0)))))
    (loop for k from 0 to n
          for x = (+ x0 (round (* k (- x1 x0)) n))
          for y = (+ y0 (round (* k (- y1 y0)) n))
          do (dotimes (dx thick) (dotimes (dy thick) (put-at (+ x dx) (+ y dy) m))))))

;; ---------------------------------------------------------------------------
;; The ground: wall, so nothing in it moves.

(defun heights ()
  "Surface row per column: two random sine waves around a random base."
  (let ((h (make-array +w+)) (base (rnd-in 425 450))
        (a1 (rnd-in 8 20)) (f1 (rnd-in 2 4)) (p1 (/ (rnd 628) 100d0))
        (a2 (rnd-in 3 8)) (f2 (rnd-in 6 10)) (p2 (/ (rnd 628) 100d0)))
    (dotimes (x +w+ h)
      (setf (aref h x)
            (round (+ base (* a1 (sin (+ p1 (/ (* x f1 pi) +w+))))
                      (* a2 (sin (+ p2 (/ (* x f2 pi) +w+))))))))))

(defun lake (h cx half m)
  "Sink a bowl into the hills around CX and fill it with M up to a level below both rims."
  (let ((level (+ 3 (max (aref h (- cx half 1)) (aref h (+ cx half 1)))))
        (depth (rnd-in 30 45)))
    (loop for x from (- cx half) to (+ cx half)
          for u = (/ (- x cx) (float half 1d0))
          for floor = (+ level (round (* depth (sqrt (max 0d0 (- 1 (* u u)))))))
          do (setf (aref h x) floor)
             (loop for y from level below floor do (put-at x y m)))))

(defun fill-empty (x0 y0 x1 y1 m)
  (loop for y from y0 to y1 do
    (loop for x from x0 to x1
          do (when (and (< -1 x +w+) (< -1 y +w+) (= (aref *grid* (+ x (* y +w+))) +empty+))
               (put-at x y m)))))

(defun hopper (cx y m &key (half 32) (deep 34) (slope 14))
  "A tank of M whose floor slopes down to a one-cell drain under CX."
  (let ((l (- cx half)) (r (+ cx half)) (b (+ y deep)))
    (bar l y l (- b slope)) (bar r y r (- b slope))
    (bar l (- b slope) (- cx 3) b) (bar r (- b slope) (1+ cx) b)
    (fill-empty (+ l 3) (+ y 3) (1- r) (+ b 2) m)
    (loop for yy from (- b 2) to (+ b 4) do (put-at cx yy +empty+))))

;; ---------------------------------------------------------------------------

(defun random-scene (&optional (seed (new-seed)))
  (setf *scene-seed* seed *scene-name* nil
        *rng* (if (zerop seed) 1 seed))
  (dotimes (k 8) (xorshift *rng*))
  (clear-world)
  (let* ((h (heights))
         ;; Three slots across the width, shuffled: big lava, small lava, water.
         (slots (let ((v (vector 102 256 410)))
                  (loop for i from 2 downto 1 do (rotatef (aref v i) (aref v (rnd (1+ i)))))
                  v))
         (big (+ (aref slots 0) (rnd-in -10 10)))
         (small (+ (aref slots 1) (rnd-in -10 10)))
         (wet (+ (aref slots 2) (rnd-in -10 10))))
    (lake h big (rnd-in 62 72) +lava+)
    (lake h small (rnd-in 28 36) +lava+)
    (lake h wet (rnd-in 36 44) +water+)
    (dotimes (x +w+)
      (loop for y from (aref h x) below +w+ do (put-at x y +wall+)))
    (hopper big (rnd-in 250 290) +water+ :half 40 :deep 44)
    (hopper small (rnd-in 270 310) +water+ :half 28 :deep 30)
    (hopper wet (rnd-in 240 280) +lava+ :half 30 :deep 34)
    (loop repeat 2 do (blob (rnd-in 60 452) (rnd-in 40 120) (rnd-in 16 24) +steam+ 5))))
