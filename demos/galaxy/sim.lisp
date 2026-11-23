;; The galaxy simulation: N particles stepped by the proved core every frame,
;; their positions packed into one reused buffer and pushed to the browser.
;; Load out/galaxy.lisp and server.lisp first.
(defpackage :galaxy
  (:use :cl)
  (:export :start :*law-label* :*field* :*shape* :*n* :*omega*))
(in-package :galaxy)

(deftype f32v () '(simple-array single-float (*)))
(deftype octets () '(simple-array (unsigned-byte 8) (*)))

;; A frame on the wire, little-endian:
;;   u32 frame number, u32 particle count, f32 step ms, f32 bytes consed by
;;   the previous frame, f32 frames per second, 3 x u32 reserved;
;;   then per particle f32 x, y, z, speed.
(defconstant +header+ 32)
(defconstant +stride+ 16)
(defconstant +max-n+ 400000)

(defvar *n* 50000 "Particles in the next galaxy; takes effect on reset.")
(defvar *law-label* "")
(defvar *omega* 1.2 "Angular speed of the galaxy's rigid rotation, radians per second.")
(defvar *dt* (/ 1.0 60))

(declaim (type function *field*))
(defvar *field*
  (lambda (x y z vx vy vz time)
    (declare (ignore x y z vx vy vz time))
    (values 0.0 0.0 0.0))
  "The force on one particle: (x y z vx vy vz time) -> fx fy fz, single-floats.
DEFFIELD in dsl.lisp replaces it.")

(declaim (type function *shape*))
(defvar *shape*
  (lambda (i n)
    (declare (ignore i n))
    (values 0.0 0.0 0.0 0.0 0.0 0.0))
  "Where particle I of N starts: (i n) -> x y z vx vy vz. DEFSHAPE replaces it.")

(defvar *on-hello* nil "Called when a page connects, to send it the scene's label.")
(defvar *parked* nil "While a frame is parked (park.lisp): the banner's lines.")
(defvar *park-choice* nil "A restart the page picked for a parked frame.")
(declaim (ftype function step-guarded))

;; Commands from the browser, applied by the simulation thread between frames.
(defvar *reset* t)
(defvar *paused* nil)

(defun on-message (text)
  (cond ((string= text "reset") (setf *reset* t))
        ((string= text "hello") (when *on-hello* (funcall *on-hello*)))
        ((string= text "pause") (setf *paused* (not *paused*)))
        ((string= text "retry") (when *parked* (setf *park-choice* 'retry-frame)))
        ((string= text "drop") (when *parked* (setf *park-choice* 'drop-field)))
        ((eql 0 (search "n=" text))
         (let ((n (parse-integer text :start 2 :junk-allowed t)))
           (when (and n (<= 1000 n +max-n+)) (setf *n* n *reset* t))))))

(defvar *seed-state* (make-random-state t))

(defun rand ()
  "A uniform single-float in [0, 1), for shapes."
  (random 1.0 *seed-state*))

(defun gauss ()
  "A standard normal single-float, for shapes."
  (* (sqrt (* -2 (log (- 1.0 (rand))))) (cos (* 2 (float pi 1.0) (rand)))))

(defun clamp (v limit)
  "V as a single-float in [-LIMIT, LIMIT]; anything that is not a real number becomes 0."
  (let ((f (if (realp v) (float v 1.0) 0.0)))
    (if (= f f) (max (- limit) (min limit f)) 0.0)))

(defun seed-galaxy (pos vel n)
  "Place N particles where *SHAPE* says. The guard laws keep a particle in the
box only once it is inside, so positions are clamped into it, and velocities
under the speed limit of 4 per axis."
  (declare (type f32v pos vel) (type fixnum n))
  (let ((*seed-state* (make-random-state t))
        (shape *shape*))
    (dotimes (i n)
      (multiple-value-bind (x y z vx vy vz) (funcall shape i n)
        (let ((j (* 3 i)))
          (setf (aref pos j) (clamp x 0.999)
                (aref pos (+ j 1)) (clamp y 0.999)
                (aref pos (+ j 2)) (clamp z 0.999)
                (aref vel j) (clamp vx 3.99)
                (aref vel (+ j 1)) (clamp vy 3.99)
                (aref vel (+ j 2)) (clamp vz 3.99)))))))

(defun step-all (pos vel n dt time)
  (declare (type f32v pos vel) (type fixnum n) (type single-float dt time)
           (optimize (speed 3) (safety 0)))
  (let ((field *field*))
    (dotimes (i n)
      (let* ((j (* 3 i))
             (x (aref pos j)) (y (aref pos (+ j 1))) (z (aref pos (+ j 2)))
             (vx (aref vel j)) (vy (aref vel (+ j 1))) (vz (aref vel (+ j 2))))
        (multiple-value-bind (fx fy fz) (funcall field x y z vx vy vz time)
          (multiple-value-bind (nx ny nz nvx nvy nvz)
              (bend.galaxy::$step$s0_1$mv x y z vx vy vz
                                          (the single-float fx) (the single-float fy)
                                          (the single-float fz) dt)
            (setf (aref pos j) nx (aref pos (+ j 1)) ny (aref pos (+ j 2)) nz
                  (aref vel j) nvx (aref vel (+ j 1)) nvy (aref vel (+ j 2)) nvz)))))))

(defun pack (frame pos vel n frame-no step-ms consed fps)
  (declare (type octets frame) (type f32v pos vel) (type fixnum n frame-no)
           (type single-float step-ms consed fps)
           (optimize (speed 3) (safety 0)))
  (sb-sys:with-pinned-objects (frame)
    (let ((sap (sb-sys:vector-sap frame)))
      (setf (sb-sys:sap-ref-32 sap 0) (ldb (byte 32 0) frame-no)
            (sb-sys:sap-ref-32 sap 4) n
            (sb-sys:sap-ref-single sap 8) step-ms
            (sb-sys:sap-ref-single sap 12) consed
            (sb-sys:sap-ref-single sap 16) fps)
      (dotimes (i n)
        (let ((o (+ +header+ (* +stride+ i)))
              (j (* 3 i)))
          (declare (type fixnum o j))
          (let ((vx (aref vel j)) (vy (aref vel (+ j 1))) (vz (aref vel (+ j 2))))
            (setf (sb-sys:sap-ref-single sap o) (aref pos j)
                  (sb-sys:sap-ref-single sap (+ o 4)) (aref pos (+ j 1))
                  (sb-sys:sap-ref-single sap (+ o 8)) (aref pos (+ j 2))
                  (sb-sys:sap-ref-single sap (+ o 12))
                  (sqrt (the (single-float 0.0) (+ (* vx vx) (* vy vy) (* vz vz)))))))))))

(defun ms-since (t0)
  (declare (type fixnum t0))
  (/ (float (- (get-internal-real-time) t0) 1.0)
     (/ internal-time-units-per-second 1000.0)))

(defvar *quit-after* nil "Seconds to run before returning, for smoke tests.")
(defvar *run-start* 0)
(defvar *last-consed* 0.0 "Bytes consed by the last frame, for tests and the REPL.")
(defvar *last-frame* 0 "The last frame number sent.")

(defun quit-due-p ()
  (and *quit-after*
       (> (- (get-internal-real-time) *run-start*)
          (* *quit-after* internal-time-units-per-second))))

(defun run ()
  "The simulation loop, 60 frames per second, until *QUIT-AFTER* seconds pass."
  (let* ((pos (make-array (* 3 +max-n+) :element-type 'single-float))
         (vel (make-array (* 3 +max-n+) :element-type 'single-float))
         (frame (make-array (+ +header+ (* +stride+ +max-n+)) :element-type '(unsigned-byte 8)))
         (n 0) (frame-no 0) (time 0.0) (step-ms 0.0) (consed 0.0) (fps 0.0)
         (period (round internal-time-units-per-second 60))
         (start (get-internal-real-time))
         (next start) (fps-t0 start) (fps-frames 0))
    (declare (type fixnum n frame-no period next fps-t0 fps-frames)
             (type single-float time step-ms consed fps))
    (setf galaxy-server:*on-message* #'on-message
          *run-start* start)
    (sb-int:with-float-traps-masked (:overflow :invalid :divide-by-zero :inexact :underflow)
      (loop
        (when (quit-due-p) (return))
        (when *reset*
          (setf *reset* nil n *n* frame-no 0 time 0.0)
          (seed-galaxy pos vel n))
        (let ((b0 (sb-ext:get-bytes-consed))
              (t0 (get-internal-real-time)))
          (unless *paused*
            (when (step-guarded pos vel n *dt* time frame-no)
              (incf time *dt*)
              (incf frame-no)))
          (setf step-ms (ms-since t0))
          (pack frame pos vel n frame-no step-ms consed fps)
          (galaxy-server:ws-send-binary frame (+ +header+ (* +stride+ n)))
          (setf consed (float (- (sb-ext:get-bytes-consed) b0) 1.0)
                *last-consed* consed *last-frame* frame-no))
        (incf fps-frames)
        (let ((now (get-internal-real-time)))
          (when (>= (- now fps-t0) internal-time-units-per-second)
            (setf fps (/ (float fps-frames 1.0)
                         (/ (float (- now fps-t0) 1.0) internal-time-units-per-second))
                  fps-frames 0 fps-t0 now))
          (setf next (max (+ next period) (- now period)))
          (let ((wait (- next now)))
            (when (plusp wait)
              (sleep (/ (float wait 1d0) internal-time-units-per-second)))))))))

(defun start ()
  "Run the simulation on its own thread and wait for it."
  (sb-thread:join-thread (sb-thread:make-thread #'run :name "galaxy sim")))
