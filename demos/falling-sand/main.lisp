;; The window. macOS wants the event loop on the main thread, so the main
;; thread only pumps SDL events, uploads the latest picture and draws the HUD;
;; the simulation runs on its own thread and hands over finished frames.
(in-package :sand-demo)

;; ---------------------------------------------------------------------------
;; Text for the HUD, written into one foreign buffer so drawing it conses nothing.

(defconstant +text-max+ 255)
(defvar *text* (sb-alien:make-alien (sb-alien:unsigned 8) 256))
(defvar *text-sap* (sb-alien:alien-sap *text*))
(declaim (type fixnum *text-len*))
(defvar *text-len* 0)

(defun t-reset () (setf *text-len* 0))
(defun t-char (ch)
  (when (< *text-len* +text-max+)
    (setf (sb-sys:sap-ref-8 *text-sap* *text-len*) (char-code ch))
    (incf *text-len*)))
(defun t-str (s) (declare (type simple-string s)) (loop for ch across s do (t-char ch)))
(defun t-name (sym)
  "SYM's name in lower case, without making a new string."
  (loop for ch across (the simple-string (symbol-name sym)) do (t-char (char-downcase ch))))
(defun t-int (n &optional (width 0))
  "N in decimal, right-aligned in WIDTH, thousands separated by commas."
  (declare (type fixnum n width))
  (let ((digits 0) (m (abs n)))
    (declare (type fixnum digits m))
    (loop do (incf digits) (setf m (floor m 10)) while (> m 0))
    (let* ((commas (floor (1- digits) 3)) (len (+ digits commas (if (< n 0) 1 0))))
      (loop repeat (- width len) do (t-char #\Space))
      (when (< n 0) (t-char #\-))
      (loop for k of-type fixnum from (1- digits) downto 0
            do (t-char (code-char (+ 48 (mod (floor (abs n) (expt 10 k)) 10))))
               (when (and (> k 0) (zerop (mod k 3))) (t-char #\,))))))
(defun t-tenths (n)
  "N tenths as d.d."
  (declare (type fixnum n))
  (t-int (floor n 10)) (t-char #\.) (t-char (code-char (+ 48 (mod n 10)))))
(defun t-draw (r x y)
  (setf (sb-sys:sap-ref-8 *text-sap* *text-len*) 0)
  (sdl3:render-debug-text r (float x 1f0) (float y 1f0) *text-sap*))

;; ---------------------------------------------------------------------------
;; Shared state between the two threads.

(defvar *tick* (sb-thread:make-semaphore :name "tick"))
(declaim (type pixels *front* *back*))
(defvar *front* (make-array +n+ :element-type '(unsigned-byte 32)))
(defvar *back* (make-array +n+ :element-type '(unsigned-byte 32)))
(defvar *running* t)
(defvar *t0* (get-internal-real-time))
(defvar *paused* nil)
(declaim (type fixnum *steps-per-frame* *step-us* *consed* *census-frame*))
(defvar *steps-per-frame* 2)
(defvar *step-us* 0 "Wall time of the last frame's sweeps, in microseconds.")
(defvar *consed* 0 "Bytes consed by the last frame on the simulation thread: brushes, sweeps, census, shader.")
(defvar *census-frame* 0)
(defvar *law-label* "block laws L1-L6: stated, proof pending"
  "Set by run.lisp from the result of the proof gate.")
(defvar *quit-after* nil "Seconds to run before closing, for smoke tests.")
(defvar *parked* nil
  "While the simulation thread is parked (park.lisp): the banner, three simple strings.")
(defvar *park-choice* nil "A restart the window picked: RETRY-FRAME or SKIP-FRAME.")
(defvar *autopour* nil "Pour sand, water and lava from three fixed points, for smoke tests.")

;; Brush requests from the main thread: a ring of (x y material radius).
(defconstant +ring+ 64)
(declaim (type (simple-array fixnum (256)) *ring*) (type fixnum *ring-head* *ring-tail*))
(defvar *ring* (make-array (* 4 +ring+) :element-type 'fixnum))
(defvar *ring-head* 0)
(defvar *ring-tail* 0)

(defun request-paint (x y m radius)
  (sb-thread:with-mutex (*lock*)
    (let ((k (* 4 (mod *ring-tail* +ring+))))
      (setf (aref *ring* k) x (aref *ring* (+ k 1)) y
            (aref *ring* (+ k 2)) m (aref *ring* (+ k 3)) radius)
      (setf *ring-tail* (mod (1+ *ring-tail*) +ring+)))))

;; The simulation thread's loop, SIMULATE, is in park.lisp: each frame runs
;; under restarts there.
(declaim (ftype function simulate))

;; ---------------------------------------------------------------------------
;; The main thread.

(defparameter *materials*
  ;; key  code     radius  name
  '((#.(char-code #\1) 1 10 "sand")
    (#.(char-code #\2) 2 10 "water")
    (#.(char-code #\3) 3 8  "lava")
    (#.(char-code #\4) 4 10 "steam")
    (#.(char-code #\5) 5 4  "stone")
    (#.(char-code #\6) 6 3  "wall")))

(defvar *brush* (first *materials*))

(defun handle-key (key)
  (let ((m (find key *materials* :key #'first)))
    (cond (m (setf *brush* m))
          ((and (= key (char-code #\7)) *mouse-brush*)
           (setf *brush* (list key -1 (second *mouse-brush*) (string-downcase (first *mouse-brush*)))))
          ((= key (char-code #\s)) (next-shader))
          ((= key (char-code #\u)) (setf *mv* (not *mv*)))
          ((= key (char-code #\Space)) (setf *paused* (not *paused*)))
          ((= key (char-code #\c)) (post #'clear-world))
          ((= key (char-code #\r)) (post #'random-scene))
          ((= key (char-code #\=)) (setf *steps-per-frame* (min 16 (1+ *steps-per-frame*))))
          ((= key (char-code #\-)) (setf *steps-per-frame* (max 1 (1- *steps-per-frame*))))
          ((and *parked* (= key 13)) (setf *park-choice* 'retry-frame))
          ((and *parked* (= key 8)) (setf *park-choice* 'skip-frame))
          ((= key 27) (setf *running* nil)))))

(defvar *hud-keys* t "Draw the key help line; NIL for screen recordings (SAND_REC).")

(defun hud (r fps)
  (declare (type fixnum fps))
  (sdl3:set-render-draw-blend-mode r sdl3:+blend+)
  (sdl3:set-render-draw-color r 0 0 0 170)
  (sdl3:with-frect (box 0 0 1024 (if *hud-keys* 156 132)) (sdl3:render-fill-rect r box))
  (sdl3:set-render-scale r 2f0 2f0)
  (sdl3:set-render-draw-color r 235 235 235 255)
  ;; line 1: speed
  (let* ((us (max 1 *step-us*)) (steps *steps-per-frame*)
         (per-step-us (max 1 (floor us steps)))
         (mcells (floor (* +n+ steps) us)))           ; cells per microsecond = M cells/s
    (t-reset)
    (t-str "FPS ") (t-int fps 3)
    (t-str " | STEP ") (t-tenths (floor per-step-us 100)) (t-str " ms")
    (t-str " | ") (t-int mcells) (t-str "M cells/s")
    (t-str " | CONSED/FRAME ") (t-int *consed*) (t-str " B")
    (t-draw r 4 4))
  ;; line 2: the ledger
  (t-reset)
  (loop for e from 0 below 4
        for name in '("SAND " "  H2O " "  ROCK " "  WALL ")
        do (t-str name) (t-int (aref *census* e))
           (t-str (if (= (aref *census* e) (aref *ledger-seen* e)) " ok" " !="))
           (unless (= (aref *census* e) (aref *ledger-seen* e)) (t-int (aref *ledger-seen* e))))
  (t-draw r 4 16)
  ;; line 3: what is proved, and which path runs
  (t-reset)
  (t-str *law-label*)
  (t-draw r 4 28)
  ;; line 4: what runs
  (t-reset)
  (t-str (if *mv* "path $step_block$mv" "path $step_block (boxed)"))
  (t-str " | shader ") (t-str *shader-name*)
  (if *scene-name*
      (progn (t-str " | world ") (t-str *scene-name*))
      (progn (t-str " | seed ") (t-int *scene-seed*)))
  (t-draw r 4 40)
  ;; line 5: brush
  (t-reset)
  (t-str "brush ") (t-str (fourth *brush*))
  (t-str " x") (t-int *steps-per-frame*)
  (t-str (if *paused* " PAUSED" ""))
  (loop for (name) in *emitters* for k from 0
        do (t-str (if (zerop k) " | pouring " " ")) (t-name name))
  (t-draw r 4 52)
  ;; line 6: keys
  (when *hud-keys*
    (t-reset)
    (t-str "1-7 brush RMB erase U path S shader -/= speed R world C clear")
    (t-draw r 4 64))
  (sdl3:set-render-scale r 1f0 1f0)
  (let ((banner *parked*))
    (when banner
      (sdl3:set-render-draw-color r 150 20 20 225)
      (sdl3:with-frect (box 0 880 1024 144) (sdl3:render-fill-rect r box))
      (sdl3:set-render-scale r 2f0 2f0)
      (sdl3:set-render-draw-color r 255 255 255 255)
      (loop for line in banner for y from 446 by 14
            do (t-reset) (t-str line) (t-draw r 8 y))
      (sdl3:set-render-scale r 1f0 1f0))))

(defun dump-ppm (path)
  (with-open-file (o path :direction :output :element-type '(unsigned-byte 8) :if-exists :supersede)
    (loop for ch across (format nil "P6 ~a ~a 255~%" +w+ +w+) do (write-byte (char-code ch) o))
    (loop for p across *front*
          do (write-byte (ldb (byte 8 16) p) o) (write-byte (ldb (byte 8 8) p) o)
             (write-byte (ldb (byte 8 0) p) o))))

(defvar *shot-path* nil
  "For tests: a path; the window writes its next rendered frame there as PPM.")

(defun dump-window (r path)
  "Write what renderer R has drawn, HUD and banner included, as a PPM."
  (let ((s (sdl3:render-read-pixels r (sb-sys:int-sap 0))))
    (unless (zerop (sb-sys:sap-int s))
      ;; SDL_Surface: flags, format, w, h, pitch (u32/int at 0..16), pixels at 24.
      (let* ((fmt (sb-sys:sap-ref-32 s 4)) (w (sb-sys:signed-sap-ref-32 s 8))
             (h (sb-sys:signed-sap-ref-32 s 12)) (pitch (sb-sys:signed-sap-ref-32 s 16))
             (px (sb-sys:sap-ref-sap s 24)) (abgr (= fmt #x16762004)))
        (with-open-file (o path :direction :output :element-type '(unsigned-byte 8) :if-exists :supersede)
          (loop for ch across (format nil "P6 ~a ~a 255~%" w h) do (write-byte (char-code ch) o))
          (dotimes (y h)
            (dotimes (x w)
              (let* ((p (sb-sys:sap-ref-32 px (+ (* y pitch) (* 4 x))))
                     (a (ldb (byte 8 16) p)) (b (ldb (byte 8 0) p)))
                (write-byte (if abgr b a) o) (write-byte (ldb (byte 8 8) p) o)
                (write-byte (if abgr a b) o)))))
        (format t "~&shot: ~a ~ax~a format #x~x~%" path w h fmt)))
    (sdl3:destroy-surface s)))

(defun start ()
  ;; Cocoa and Metal compute with floats that SBCL's default traps turn into
  ;; SIGFPE, so the main thread runs with them masked.
  (sb-int:with-float-traps-masked (:invalid :divide-by-zero :overflow :inexact :underflow)
    (start-1)))

(defun start-1 ()
  (unless (sdl3:init sdl3:+init-video+) (error "SDL_Init: ~a" (sdl3:get-error)))
  (let* ((win (sdl3:create-window "Proved falling sand - Bend 2 -> bend-emit-cl -> SBCL" 1024 1024 sdl3:+window-resizable+))
         (r (sdl3:create-renderer win nil))
         (tex (sdl3:create-texture r sdl3:+argb8888+ sdl3:+streaming+ +w+ +w+))
         (null (sb-sys:int-sap 0)))
    (when (zerop (sb-sys:sap-int tex)) (error "SDL_CreateTexture: ~a" (sdl3:get-error)))
    (sdl3:set-texture-scale-mode tex 0)
    ;; Drawing stays in 1024x1024 coordinates whatever size the window is given.
    (sdl3:set-render-logical-presentation r 1024 1024 sdl3:+logical-letterbox+)
    (sdl3:set-render-vsync r 1)
    (random-scene (or *first-seed* (new-seed)))
    (setf *running* t)
    (let ((sim (sb-thread:make-thread #'simulate :name "simulation"))
          (frames 0) (fps 0) (t-fps (get-internal-real-time)))
      (sb-alien:with-alien ((ev (array (sb-alien:unsigned 8) 128))
                            (mxy (array single-float 2)))
        (let ((ev (sb-alien:alien-sap ev)) (mxy (sb-alien:alien-sap mxy)))
          (loop while *running* do
            (loop while (sdl3:poll-event ev) do
              (case (sdl3:event-type ev)
                (#.sdl3:+event-quit+ (setf *running* nil))
                (#.sdl3:+event-key-down+ (handle-key (sdl3:event-key ev)))))
            (let* ((buttons (sdl3:get-mouse-state mxy (sb-sys:sap+ mxy 4)))
                   (_ (sdl3:render-coordinates-from-window
                       r (sb-sys:sap-ref-single mxy 0) (sb-sys:sap-ref-single mxy 4)
                       mxy (sb-sys:sap+ mxy 4)))
                   (x (floor (sb-sys:sap-ref-single mxy 0) 2))
                   (y (floor (sb-sys:sap-ref-single mxy 4) 2)))
              (declare (ignore _))
              (cond ((logtest buttons sdl3:+button-left+)
                     (request-paint x y (second *brush*) (third *brush*)))
                    ((logtest buttons sdl3:+button-right+)
                     (request-paint x y +empty+ 12))))
            (when *autopour*
              (request-paint 120 30 +sand+ 10)
              (request-paint 380 30 +water+ 10)
              (when (zerop (mod frames 3)) (request-paint 250 30 +lava+ 6)))
            (sb-thread:signal-semaphore *tick*)
            (sb-thread:with-mutex (*lock*)
              (let ((front *front*))
                (sb-sys:with-pinned-objects (front)
                  (sdl3:update-texture tex null (sb-sys:vector-sap front) (* 4 +w+)))))
            (sdl3:set-render-draw-color r 0 0 0 255) ; the letterbox bars
            (sdl3:render-clear r)
            (sdl3:render-texture r tex null null)
            (hud r fps)
            (let ((shot *shot-path*))
              (when shot (setf *shot-path* nil) (dump-window r shot)))
            (sdl3:render-present r)
            (incf frames)
            (when (and *quit-after*
                       (> (get-internal-real-time) (* *quit-after* internal-time-units-per-second)))
              (format t "~&smoke: seed ~a fps ~a step-us ~a consed ~a census ~a ledger ~a~%"
                      *scene-seed* fps *step-us* *consed* *census* *ledger-seen*)
              (dump-ppm "/tmp/sand-frame.ppm")
              (setf *running* nil))
            (let ((now (get-internal-real-time)))
              (when (>= (- now t-fps) internal-time-units-per-second)
                (setf fps frames frames 0 t-fps now))))))
      (sb-thread:signal-semaphore *tick*)
      (sb-thread:join-thread sim :default nil :timeout 2))
    (sdl3:quit)))
