;; Act 3: evaluate these one at a time (C-M-x in SLY) while the window runs.
(in-package :sand-demo)

;; A heat picture: lava flickers, steam glows, everything cold goes dark.
(defshader thermal-glow (cell i x y time)
  (cell-case cell
    (lava (let ((f (+ 0.75 (* 0.25 (sin (+ (* 6.0 time) (* 0.05 (+ x y)) (/ (hash i) 40.0)))))))
            (rgb (* 255 f) (* 150 f f) (* 40 f f f))))
    (steam (rgb 255 (+ 170 (ash (hash i) -3)) 110))
    (stone (rgb 95 42 30))
    (water (rgb 18 28 (+ 55 (ash (hash i) -3))))
    (sand (rgb 72 62 46))
    (t (base cell))))

;; Light: lava and steam light up the cells around them, through walls too.
;; Each cell looks at three rings of 8 cells, 3, 8 and 16 away, the nearer
;; counting more; whatever no light reaches is dimmed, so the glow carries
;; the picture.
(defshader ember-glow (cell i time)
  (let ((heat (around ((-3 0 4) (3 0 4) (0 -3 4) (0 3 4)
                       (-2 -2 4) (2 -2 4) (-2 2 4) (2 2 4)
                       (-8 0 2) (8 0 2) (0 -8 2) (0 8 2)
                       (-6 -6 2) (6 -6 2) (-6 6 2) (6 6 2)
                       (-16 0 1) (16 0 1) (0 -16 1) (0 16 1)
                       (-11 -11 1) (11 -11 1) (-11 11 1) (11 11 1))
                      (lava 3) (steam 1))))
    (cell-case cell
      (lava (let ((f (+ 0.8 (* 0.2 (sin (+ (* 5.0 time) (/ (hash i) 30.0)))))))
              (rgb 255 (* 210 f) (* 90 f f))))
      (t (let ((c (base cell)))
           (rgb (+ (ash (* 3 (ldb (byte 8 16) c)) -3) (* 3 heat))
                (+ (ash (* 3 (ldb (byte 8 8) c)) -3) heat)
                (+ (ash (* 3 (ldb (byte 8 0) c)) -3) (ash heat -2))))))))

;; Back to the classic colours; S in the window cycles through every shader.
;; (use-shader 'classic)

;; An emitter that sweeps across the top, pouring lava and sand.
(defbrush volcano :radius 6 :mix ((lava 7) (sand 3)) :rate 4
  :at ((+ 256 (* 150 (sin (* 0.7 time)))) 30))

;; (stop 'volcano)

;; A mouse brush on key 7: sand, water and lava at once.
(defbrush confetti :radius 14 :mix ((sand 1) (water 1) (lava 1)))

;; An hourglass full of sand.
(defscene hourglass
  (bar 136 60 378 60)
  (bar 136 60 252 250) (bar 376 60 260 250)
  (bar 252 256 136 450) (bar 260 256 376 450)
  (bar 136 450 378 450)
  (loop for y from 70 to 225
        for half = (- 120 (round (* (- y 60) 116) 190))
        do (rect (+ (- 256 half) 6) y (- (+ 256 half) 6) y sand)))

;; Act 4: a shader with a bug. Every 64th column divides by zero, so the first
;; frame that draws lava there parks the world on the live stack.
(defshader heat-wave (cell x)
  (cell-case cell
    (lava (rgb 255 (truncate 2048 (mod x 64)) 0))
    (t (base cell))))

;; The fix: re-evaluate it with (1+ (mod x 64)), then pick RETRY-FRAME in the
;; SLY debugger (or press Enter in the window when no SLY is connected).
