;; DEFFIELD and DEFSHAPE: program the running galaxy from the REPL.
;; Load after sim.lisp. The forms meant for acts 3 and 4 are in examples.lisp.
(in-package :galaxy)

;;; Fields
;;
;; (deffield NAME ((PARAM INIT) ...) BODY...)
;;
;; BODY computes the force on one particle and returns it as three values.
;; It sees the particle's X Y Z and VX VY VZ, the simulation TIME, and R, the
;; distance from the centre, all single-floats. Each INIT is evaluated once,
;; when the field is compiled, and its value is fixed into the code.
;;
;; Each field is compiled into its own function, named FIELD-<NAME>, so a
;; backtrace shows which field failed. Every active field adds its force: one
;; compiled function that becomes *FIELD* calls each of them in turn. Defining
;; a field makes it active; redefining an active one replaces it in place.
;; A field must return three real numbers; anything else is a TYPE-ERROR
;; signalled inside FIELD-<NAME>, and act 4 parks the frame there.
;;
;; A field is host code: no law covers it. Whatever it returns, Inf and NaN
;; included, the core's guard laws still keep every particle in the box and
;; under the speed limit.

(defvar *field-defs* (make-hash-table) "Field name -> (params . body).")
(defvar *field-fns* (make-hash-table) "Field name -> its compiled function.")
(defvar *active-fields* '() "Names of the fields in *FIELD*, in the order they add.")
(defvar *shapes* (make-hash-table) "Shape name -> function (i n) -> x y z vx vy vz.")
(defvar *shape-name* nil)

(defun label ()
  (format nil "field ~:[none~;~:*~{~(~a~)~^ + ~}~] | shape ~(~a~)"
          *active-fields* *shape-name*))

(defun announce ()
  (galaxy-server:ws-send-text (format nil "label~%~a" (label)))
  (label))

(setf *on-hello* #'announce)

(defun field-symbol (name)
  (intern (format nil "FIELD-~a" (symbol-name name)) :galaxy))

(defun compile-field (name)
  "Compile the field NAME into the function FIELD-<NAME>: (x y z vx vy vz time r)
-> fx fy fz, single-floats."
  (destructuring-bind (params . body) (gethash name *field-defs*)
    (setf (gethash name *field-fns*)
          (let ((*error-output* (make-broadcast-stream)))
            (compile nil
                     `(sb-int:named-lambda ,(field-symbol name) (x y z vx vy vz time r)
                        (declare (type single-float x y z vx vy vz time r)
                                 (ignorable x y z vx vy vz time r)
                                 (optimize (speed 3) (safety 1) (debug 1)))
                        (let ,(loop for (p init) in params
                                    collect `(,p ,(float (eval init) 1.0)))
                          (declare (type single-float ,@(mapcar #'first params))
                                   (ignorable ,@(mapcar #'first params)))
                          (multiple-value-bind (ax ay az) (progn ,@body)
                            (values (float ax 1.0) (float ay 1.0) (float az 1.0))))))))))

(defun fuse (names)
  "The source of one function summing the forces of the fields NAMES."
  `(lambda (x y z vx vy vz time)
     (declare (type single-float x y z vx vy vz time)
              (ignorable x y z vx vy vz time)
              (optimize (speed 3) (safety 1) (debug 1)))
     (let ((r (sqrt (the (single-float 0.0) (+ (* x x) (* y y) (* z z)))))
           (fx 0.0) (fy 0.0) (fz 0.0))
       (declare (type single-float r fx fy fz) (ignorable r))
       ,@(loop for name in names
               collect `(multiple-value-bind (ax ay az)
                            (funcall (the function ',(gethash name *field-fns*))
                                     x y z vx vy vz time r)
                          (declare (type single-float ax ay az))
                          (incf fx ax) (incf fy ay) (incf fz az)))
       (values fx fy fz))))

(defun install-fields (names)
  "Compile the fields NAMES into one function and make it the running *FIELD*."
  (dolist (name names)
    (unless (gethash name *field-defs*) (error "No field named ~s." name)))
  (let ((f (let ((*error-output* (make-broadcast-stream)))
             (compile nil (fuse names)))))
    (setf *field* f
          *active-fields* names))
  (announce))

(defmacro deffield (name (&rest params) &body body)
  "Define the field NAME and make it active; see the top of dsl.lisp."
  `(progn
     (setf (gethash ',name *field-defs*)
           '(,(mapcar (lambda (p) (if (consp p) p (list p 0.0))) params) ,@body))
     (compile-field ',name)
     (install-fields (if (member ',name *active-fields*)
                         *active-fields*
                         (append *active-fields* (list ',name))))))

(defmacro fields (&rest names)
  "Make exactly the fields NAMES active: (fields well vortex), or (fields) for none."
  `(install-fields ',names))

(defun drop (name)
  "Deactivate the field NAME."
  (install-fields (remove name *active-fields*)))

;;; Shapes
;;
;; (defshape NAME (I N) BODY...)
;;
;; BODY places particle I of N and returns X Y Z VX VY VZ. (rand) gives a
;; uniform number in [0, 1) and (gauss) a standard normal one. Defining a
;; shape uses it and starts a new galaxy; R in the page starts another.
;; Positions are clamped into the box and velocities under the speed limit.

(defun use-shape (name)
  (setf *shape* (or (gethash name *shapes*) (error "No shape named ~s." name))
        *shape-name* name
        *reset* t)
  (announce))

(defmacro defshape (name (i n) &body body)
  "Define the shape NAME and start a galaxy from it; see above."
  `(progn
     (setf (gethash ',name *shapes*)
           (lambda (,i ,n)
             (declare (type fixnum ,i ,n) (ignorable ,i ,n))
             ,@body))
     (use-shape ',name)))

;;; The galaxy at start

;; A harmonic well: the force grows with the distance from the centre, so
;; every particle orbits with the same period and the arms turn as one
;; instead of winding up into rings.
(deffield well ((k (- (* *omega* *omega*))))
  (values (* k x) (* k y) (* k z)))

;; Three spiral arms in the x-z plane, each particle on a circular orbit.
(defshape spiral (i n)
  (let* ((arm (mod i 3))
         (r (+ 0.04 (* 0.82 (expt (rand) 0.8))))
         (theta (+ (* arm (/ (* 2 pi) 3)) (* 4.5 r) (* 0.35 (gauss) (- 1.1 r))))
         (v (* *omega* r)))
    (values (* r (cos theta))
            (* 0.04 (gauss) (- 1.0 (* 0.8 r)))
            (* r (sin theta))
            (* v (- (sin theta)))
            0.0
            (* v (cos theta)))))
