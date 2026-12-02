;; Act 3: evaluate these one at a time (C-M-x in SLY) while the page runs.
(in-package :galaxy)

;; A vortex around the vertical axis: it drags every particle toward a
;; faster spin, so the arms swing outward until the well holds them.
(deffield vortex ((spin 2.0) (grip 0.6))
  (values (* grip (- (* spin (- z)) vx))
          (* grip (- vy))
          (* grip (- (* spin x) vz))))

;; Breathing: the whole galaxy is pushed out and pulled in once a second.
(deffield pulse ((strength 0.8) (rate (* 2 pi)))
  (let ((s (* strength (sin (* rate time)))))
    (values (* s x) (* s y) (* s z))))

;; Two attractors circling the centre. Near either one the force grows
;; without bound; a particle that would be flung out of the box bounces.
(deffield twins ((g 0.02) (soft 0.0004))
  (let* ((a (* 0.9 time))
         (cx (* 0.5 (cos a))) (cz (* 0.5 (sin a))))
    (flet ((pull (px pz)
             (let* ((dx (- px x)) (dy (- y)) (dz (- pz z))
                    (d2 (+ (* dx dx) (* dy dy) (* dz dz) soft))
                    (k (/ g (* d2 (sqrt d2)))))
               (values (* k dx) (* k dy) (* k dz)))))
      (multiple-value-bind (ax ay az) (pull cx cz)
        (multiple-value-bind (bx by bz) (pull (- cx) (- cz))
          (values (+ ax bx) (+ ay by) (+ az bz)))))))

;; Change the line-up without redefining anything:
;; (fields well vortex)
;; (drop 'pulse)
;; (fields)            ; no force at all: particles fly straight and bounce

;; A ring tilted by 0.5 radians, every particle on a circular orbit in the well.
(defshape ring (i n)
  (let* ((theta (* 2 pi (rand)))
         (r (+ 0.6 (* 0.03 (gauss))))
         (tilt 0.5)
         (z (* r (sin theta)))
         (v (* *omega* r))
         (vz (* v (cos theta))))
    (values (* r (cos theta)) (* z (sin tilt)) (* z (cos tilt))
            (* v (- (sin theta))) (* vz (sin tilt)) (* vz (cos tilt)))))

;; A shell at rest. In the well every particle takes the same time to reach
;; the centre, so the sphere collapses to a point and grows back, over and over.
(defshape shell (i n)
  (let* ((u (- (* 2 (rand)) 1)) (phi (* 2 pi (rand)))
         (s (sqrt (- 1 (* u u)))) (r 0.8))
    (values (* r s (cos phi)) (* r u) (* r s (sin phi)) 0.0 0.0 0.0)))

;; Back to the start:
;; (fields well)
;; (use-shape 'spiral)

;; Act 4: a ripple meant to push particles outward past r = 0.5. Inside that
;; radius (- r 0.5) is negative, and in Common Lisp the square root of a
;; negative number is a complex number, not NaN. A field must return real
;; numbers, so the first frame signals a TYPE-ERROR inside FIELD-RIPPLE and
;; the galaxy parks on that frame.
(deffield ripple ((strength 0.9))
  (let ((s (* strength (sqrt (- r 0.5)))))
    (values (* s x) (* s y) (* s z))))

;; The fix: no push inside r = 0.5. Evaluate it, then pick RETRY-FRAME.
;; (deffield ripple ((strength 0.9))
;;   (let ((s (* strength (sqrt (max 0.0 (- r 0.5))))))
;;     (values (* s x) (* s y) (* s z))))

;; By contrast, (/ 1.0 0.0) parks nothing: float traps are masked, so it is
;; +Inf, and the core's guard keeps the particle in the box anyway.
;; (deffield kick () (values (/ 1.0 (- r r)) 0.0 0.0))
