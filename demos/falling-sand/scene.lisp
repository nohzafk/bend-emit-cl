;; The world the window opens on: built from a seed, so every start differs and
;; a seed names a world again (SAND_SEED=<n> ./run.sh). The pieces are the same
;; every time: stone hills with a lava lake and a water lake, a row of wall
;; pieces (ledges, funnels, draining tanks) in the middle, and blobs of loose
;; material at the top, one of them water right over the lava. Every write goes
;; through put-cell, so the ledger counts the scene as injected.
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
;; The ground.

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
        (depth (rnd-in 18 30)))
    (loop for x from (- cx half) to (+ cx half)
          for u = (/ (- x cx) (float half 1d0))
          for floor = (+ level (round (* depth (sqrt (max 0d0 (- 1 (* u u)))))))
          do (setf (aref h x) floor)
             (loop for y from level below floor do (put-at x y m)))))

(defun ground ()
  "Stone hills on a wall floor, a lava lake on one side and a water lake on the
other. Returns the lava lake's centre column."
  (let* ((h (heights))
         (lava-left (zerop (rnd 2)))
         (lava-x (if lava-left (rnd-in 90 190) (rnd-in 322 422)))
         (water-x (if lava-left (rnd-in 322 422) (rnd-in 90 190))))
    (lake h lava-x (rnd-in 28 40) +lava+)
    (lake h water-x (rnd-in 30 45) +water+)
    (dotimes (x +w+)
      (loop for y from (aref h x) below (1- +w+) do (put-at x y +stone+))
      (put-at x (1- +w+) +wall+))
    lava-x))

;; ---------------------------------------------------------------------------
;; Wall pieces, one per quarter of the width, at mid height.

(defun ledge (x0 y)
  (let ((len (rnd-in 70 110)) (drop (- (rnd-in 0 70) 35)))
    (bar (+ x0 (rnd-in 0 10)) y (+ x0 len) (+ y drop))))

(defun funnel (x0 y)
  (let ((cx (+ x0 64)) (half (rnd-in 40 55)) (gap (rnd-in 3 6)) (tall (rnd-in 30 45)))
    (bar (- cx half) y (- cx gap 3) (+ y tall))
    (bar (+ cx half) y (+ cx gap) (+ y tall))))

(defun tank (x0 y)
  "A wall box with a drain hole in its floor, filled with water, sand or lava."
  (let* ((l (+ x0 (rnd-in 15 30))) (r (+ l (rnd-in 55 75))) (b (+ y (rnd-in 35 50)))
         (hole (rnd-in (+ l 10) (- r 14)))
         (m (let ((k (rnd 10))) (cond ((< k 5) +water+) ((< k 8) +sand+) (t +lava+)))))
    (bar l y l b) (bar r y r b)
    (bar l b (- hole 3) b) (bar (+ hole 4) b r b)
    (loop for yy from (+ y 6) below b do
      (loop for xx from (+ l 3) below r do (put-at xx yy m)))))

;; ---------------------------------------------------------------------------

(defun random-scene (&optional (seed (new-seed)))
  (setf *scene-seed* seed *scene-name* nil
        *rng* (if (zerop seed) 1 seed))
  (dotimes (k 8) (xorshift *rng*))
  (clear-world)
  (let ((lava-x (ground)))
    (dotimes (q 4)
      (let ((x0 (* q 128)) (y (rnd-in 215 320)))
        (case (rnd 3) (0 (ledge x0 y)) (1 (funnel x0 y)) (2 (tank x0 y)))))
    ;; Water over the lava lake, so the first seconds make stone and steam.
    (blob lava-x (rnd-in 40 90) (rnd-in 14 20) +water+ 7)
    (loop repeat (rnd-in 2 4)
          do (blob (rnd-in 40 472) (rnd-in 30 150) (rnd-in 12 24)
                   (if (< (rnd 3) 2) +sand+ +water+) 7))))
