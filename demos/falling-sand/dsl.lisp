;; Act 3: three macros for programming the running world from the REPL.
;;
;;   (defshader NAME (VARS...) BODY)  how a cell is coloured: BODY is the ARGB
;;                                     of one cell, compiled into a loop over the
;;                                     grid; the window switches to it at once.
;;   (defbrush NAME &key ...)          a brush that mixes materials; with :at it
;;                                     is an emitter that pours every frame.
;;   (defscene NAME BODY)              a world built from bars, blobs and rects.
;;
;; In all three bodies the material names (empty sand water lava steam stone
;; wall) stand for their cell codes. Work in the SAND-DEMO package.
;;
;; Everything that touches the grid runs on the simulation thread: a macro
;; called from the REPL compiles there and hands its function over (post).
(in-package :sand-demo)

;; What the macros read while they expand, so the compiler needs it too.
(eval-when (:compile-toplevel :load-toplevel :execute)
  (defparameter *material-names*
    '((empty . 0) (sand . 1) (water . 2) (lava . 3) (steam . 4) (stone . 5) (wall . 6)))
  (defparameter *shader-vars* '("CELL" "X" "Y" "I" "FRAME" "TIME"))
  (defun material-code (sym)
    (or (cdr (assoc (string sym) *material-names* :key #'string :test #'string=))
        (error "~s is not a material; the materials are~{ ~(~a~)~}."
               sym (mapcar #'car *material-names*)))))

(defmacro with-materials (&body body)
  `(symbol-macrolet ,(loop for (name . code) in *material-names* collect (list name code))
     ,@body))

(defmacro cell-case (cell &body clauses)
  "CASE over a cell code whose keys are material names."
  `(case ,cell
     ,@(loop for (keys . body) in clauses
             collect (cons (if (member keys '(t otherwise))
                               keys
                               (mapcar #'material-code (if (listp keys) keys (list keys))))
                           body))))

(declaim (type single-float *time*))
(defvar *time* 0f0 "Seconds since the window opened, as the simulation thread sees it.")

;; ---------------------------------------------------------------------------
;; Colour helpers for shader bodies. All inline, all on immediates.

(declaim (inline chan rgb darken hash))
(defun chan (v)
  (typecase v
    (fixnum (max 0 (min 255 v)))
    (single-float (truncate (max 0f0 (min 255f0 v))))
    (t (max 0 (min 255 (round v))))))
(defun rgb (r g b)
  "An opaque ARGB pixel; each channel is clamped to 0..255."
  (logior #xff000000 (ash (chan r) 16) (ash (chan g) 8) (chan b)))
(defun darken (c k)
  "Pixel C with K (0..15) taken off every channel."
  (declare (type (unsigned-byte 32) c) (type (integer 0 15) k))
  (- c (* k #x020202)))
(defun hash (i)
  "A fixed pseudo-random 0..255 per grid index."
  (declare (type fixnum i))
  (logand (ash (* (logand i #xffff) 2654435761) -24) 255))

;; ---------------------------------------------------------------------------
;; Shaders.

(defvar *shaders* '() "(name . function) in the order they were defined.")
(defvar *shader* nil "The function that paints the picture: (out) -> nil.")
(defvar *shader-name* "")

(defun use-shader (name)
  (let ((entry (assoc (string name) *shaders* :key #'string :test #'string=)))
    (unless entry (error "No shader named ~s." name))
    (setf *shader-name* (string-downcase (car entry))
          *shader* (cdr entry))
    (car entry)))

(defun next-shader ()
  (let* ((names (mapcar #'car *shaders*))
         (at (position *shader-name* names :key #'string-downcase :test #'string=)))
    (use-shader (nth (mod (1+ (or at -1)) (length names)) names))))

(defmacro defshader (name (&rest vars) &body body)
  "VARS names the per-cell values BODY reads, any of: cell (its code), x, y,
i (grid index), frame, time (seconds, single-float). BODY returns the ARGB
pixel; inside it (base cell) is the classic colour of a cell, and (near dx dy)
is the code of the cell dx right and dy down, clamped at the grid's edges.
(around ((dx dy w) ...) (material value) ...) adds up, over the listed
neighbours, w times the value of the neighbour's material (0 if unlisted); the
list is literal and unrolled when the shader compiles."
  (dolist (v vars)
    (unless (member (string v) *shader-vars* :test #'string=)
      (error "defshader ~a: ~s is not one of~{ ~(~a~)~}." name v *shader-vars*)))
  (flet ((var (n) (or (find n vars :key #'string :test #'string=) (gensym n))))
    (let ((cell (var "CELL")) (x (var "X")) (y (var "Y")) (i (var "I"))
          (frame (var "FRAME")) (time (var "TIME"))
          (fname (intern (format nil "SHADER-~a" name))) (g (gensym "G")) (pal (gensym "PAL")))
      `(progn
         (defun ,fname (out)
           (declare (type pixels out) (optimize (speed 3) (safety 1)))
           (let ((,g *grid*) (,pal *palette*) (,frame *frame*) (,time *time*))
             (declare (ignorable ,frame ,time))
             (macrolet ((base (c) `(aref ,',pal ,c))
                        (near (dx dy)
                          `(aref ,',g (+ (max 0 (min (1- +w+) (+ ,',x ,dx)))
                                         (* +w+ (max 0 (min (1- +w+) (+ ,',y ,dy)))))))
                        (around (taps &rest values)
                          `(+ ,@(loop for (dx dy w) in taps
                                      collect `(* ,w (cell-case (near ,dx ,dy) ,@values (t 0)))))))
               (dotimes (,i +n+)
                 (let* ((,cell (aref ,g ,i)) (,x (logand ,i (1- +w+))) (,y (ash ,i -9)))
                   (declare (ignorable ,cell ,x ,y))
                   (setf (aref out ,i)
                         (the (unsigned-byte 32) (with-materials ,@body))))))))
         (setf *shaders* (append (remove (string ',name) *shaders* :key (lambda (e) (string (car e))) :test #'string=)
                                 (list (cons ',name #',fname))))
         (use-shader ',name)))))

;; ---------------------------------------------------------------------------
;; Brushes.

(defvar *emitters* '() "(name . function) run once a frame on the simulation thread.")
(defvar *mouse-brush* nil "(name radius function), the brush on key 7.")

(declaim (inline coord))
(defun coord (v)
  "A position form's value as a fixnum, without consing for floats."
  (typecase v
    (fixnum v)
    (single-float (truncate (max -1f6 (min 1f6 v))))
    (t (round v))))

(defmacro defbrush (name &key (radius 10) (mix '((sand 1))) (rate 3) at)
  "MIX is ((material weight) ...): each cell the brush fills is one of those,
in proportion to the weights. RATE (0..8) is how many eighths of the empty
cells in the disc get filled each time. With :at (X Y), forms that may read
time and frame, the brush is an emitter that pours there every frame;
without it, the brush goes on key 7 and the left mouse button."
  (let* ((total (reduce #'+ mix :key #'second))
         (cuts (loop with acc = 0 for (m w) in mix
                     do (incf acc w)
                     collect (list (round (* 256 acc) total) (material-code m))))
         (fname (intern (format nil "BRUSH-~a" name))))
    `(progn
       (defun ,fname (cx cy)
         (declare (type fixnum cx cy) (optimize (speed 3) (safety 1)))
         (let ((s *seed*) (r ,radius) (g *grid*))
           (declare (type (unsigned-byte 32) s) (type fixnum r))
           (loop for y of-type fixnum from (max 0 (- cy r)) to (min (1- +w+) (+ cy r)) do
             (loop for x of-type fixnum from (max 0 (- cx r)) to (min (1- +w+) (+ cx r)) do
               (when (<= (+ (* (- x cx) (- x cx)) (* (- y cy) (- y cy))) (* r r))
                 (let ((i (+ x (* y +w+))))
                   (xorshift s)
                   (when (and (= (aref g i) +empty+) (< (logand s 7) ,rate))
                     (let ((k (logand (ash s -8) 255)))
                       (put-cell i (cond ,@(loop for (cut code) in cuts
                                                 collect `((< k ,cut) ,code))
                                         (t ,(second (car (last cuts))))))))))))
           (setf *seed* s)))
       ,(if at
            `(post (lambda ()
                     (setf *emitters*
                           (acons ',name
                                  (lambda ()
                                    (let ((time *time*) (frame *frame*))
                                      (declare (ignorable time frame))
                                      (,fname (coord ,(first at)) (coord ,(second at)))))
                                  (remove ',name *emitters* :key #'car)))))
            `(setf *mouse-brush* (list ',name ,radius #',fname)))
       ',name)))

(defun stop (name)
  "Stop the emitter NAME."
  (post (lambda () (setf *emitters* (remove name *emitters* :key #'car))))
  name)

(defun run-emitters ()
  (dolist (e *emitters*) (funcall (the function (cdr e)))))

;; ---------------------------------------------------------------------------
;; Scenes.

(defvar *scenes* '() "(name . function)")

(defun rect (x0 y0 x1 y1 m &optional (density 8))
  "Fill the box from (X0,Y0) to (X1,Y1); DENSITY eighths of its cells are written."
  (loop for y from y0 to y1 do
    (loop for x from x0 to x1 do (when (< (rnd 8) density) (put-at x y m)))))

(defmacro defscene (name &body body)
  "A world: BODY draws into an empty grid with bar, blob, rect and put-at.
Defining it shows it; (load-scene 'NAME) shows it again."
  (let ((fname (intern (format nil "SCENE-~a" name))))
    `(progn
       (defun ,fname () (with-materials ,@body))
       (setf *scenes* (acons ',name #',fname (remove ',name *scenes* :key #'car)))
       (load-scene ',name))))

(defun load-scene (name)
  (let ((f (cdr (assoc name *scenes*))))
    (unless f (error "No scene named ~s." name))
    (post (lambda ()
            (clear-world)
            (setf *rng* 1 *scene-name* (string-downcase name))
            (funcall f)))
    name))

;; ---------------------------------------------------------------------------
;; The picture the window opens with, written with defshader itself.

(defshader classic (cell i)
  (cell-case cell
    ((sand stone) (darken (base cell) (logand (ash (hash i) -4) 15)))
    (t (base cell))))
