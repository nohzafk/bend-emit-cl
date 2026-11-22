;;;; sbcl --script census.lisp FASL ADAPTER INPUT PACKAGE OP TUPLES ROWS
;;;; Runs one call of one op inside an arena and counts, by type, the objects
;;;; left in the arena: every object the call allocated, since nothing in an
;;;; arena is collected. The op's input is prepared outside the arena.
;;;; census.sh calls this.

(setf sb-impl::*default-external-format* :utf-8)
(destructuring-bind (fasl adapter input package op tuples rows) (last sb-ext:*posix-argv* 7)
  (defparameter *fasl* fasl)
  (defparameter *adapter* adapter)
  (defparameter *input* input)
  (defparameter *package-name* package)
  (defparameter *op* op)
  (defparameter *tuples* (string= tuples "t"))
  (defparameter *rows* (parse-integer rows)))
(load *fasl*)
(defparameter *package-of-core*
  (find-package (string-upcase (format nil "bend.text-~a" *package-name*))))

;; With *tuples*, a pair by what it holds: the type of each component.
(defun component (x)
  (typecase x
    (fixnum 'fixnum) (null 'nil) ((eql t) 't) (structure-object (type-of x))
    (simple-vector 'simple-vector) (string 'string) (t (type-of x))))

(defun key (x)
  (let ((tuple (find-symbol "TUPLE" *package-of-core*)))
    (when (and *tuples* tuple (typep x tuple))
      (return-from key
        (list :tuple
              (component (funcall (find-symbol "TUPLE-FST" *package-of-core*) x))
              (component (funcall (find-symbol "TUPLE-SND" *package-of-core*) x))))))
  (typecase x
    (cons 'cons)
    (sb-kernel:closure (list :closure (sb-kernel:%fun-name (sb-kernel:%closure-fun x))))
    (sb-kernel:funcallable-instance 'funcallable-instance)
    (structure-object (type-of x))
    (simple-vector (list :simple-vector (length x)))
    (string 'string)
    (vector (list :vector (array-element-type x)))
    (t (type-of x))))

;; A key as text: closure, tuple, simple-vector or vector followed by what
;; tells them apart, symbols of the core's package unqualified, and the module
;; hash in an imported module's names ($0X<hex>_) dropped.
(defun key-text (k)
  (let* ((s (let ((*package* *package-of-core*) (*print-pretty* nil))
              (if (consp k)
                  (format nil "~(~a~)~{ ~s~}" (car k) (cdr k))
                  (prin1-to-string k))))
         (out (make-string-output-stream)) (i 0) (n (length s)))
    (loop while (< i n)
          do (if (and (< (+ i 3) n) (string= "$0X" s :start2 i :end2 (+ i 3)))
                 (setf i (1+ (or (position #\_ s :start i) (1- n))))
                 (progn (write-char (char s i) out) (incf i))))
    (get-output-stream-string out)))

;; Every object in the arena, counted by key: (count . bytes). Walks each
;; block from its base to its free pointer; SBCL lays a block out as
;; struct arena_memblk { freeptr; limit; next; base }.
(defun census (arena)
  (let ((h (make-hash-table :test 'equal))
        (blk (sb-sys:int-sap (sb-vm::arena-first-block arena))))
    (loop
      (sb-vm::map-objects-in-range
       (lambda (obj type size)
         (declare (ignore type))
         (let* ((k (key obj))
                (e (or (gethash k h) (setf (gethash k h) (cons 0 0)))))
           (incf (car e)) (incf (cdr e) size)))
       (sb-kernel:%make-lisp-obj (sb-sys:sap-int (sb-sys:sap-ref-sap blk 24)))
       (sb-kernel:%make-lisp-obj (sb-sys:sap-int (sb-sys:sap-ref-sap blk 0))))
      (setq blk (sb-sys:sap-ref-sap blk 16))
      (when (zerop (sb-sys:sap-int blk)) (return)))
    h))

;; The adapter's TIMED: of the ops it names, the one asked for runs, once to
;; warm up (what a first call caches goes to the heap) and once in the arena.
(defvar *arena* nil)
(defvar *keep* nil)
(defun timed (name reps prepare op check)
  (declare (ignore reps check))
  (when (string= name *op*)
    (funcall op (funcall prepare))
    (let ((input (funcall prepare)))
      (setf *arena* (sb-vm:new-arena (* 512 1024 1024) (* 512 1024 1024) 16))
      (setf *keep* (sb-vm:with-arena (*arena*) (funcall op input))))))
(load *adapter*)
(funcall (symbol-function 'benchmark) 1 *input*)
(unless *arena*
  (format *error-output* "no op ~a in package ~a~%" *op* *package-name*)
  (sb-ext:exit :code 2))

(let ((h (funcall (compile nil '(lambda () (census *arena*)))))
      (rows nil) (count 0) (bytes 0))
  (maphash (lambda (k v) (push (list (key-text k) (car v) (cdr v)) rows)
                         (incf count (car v)) (incf bytes (cdr v)))
           h)
  (setf rows (sort rows #'> :key #'third))
  (format t "~a ~a: ~,1f MB in the arena, ~d objects~%~%"
          *package-name* *op* (/ (sb-vm:arena-bytes-used *arena*) 1d6) count)
  (format t "~10@a ~10@a ~6@a  ~a~%" "count" "MB" "share" "type")
  (flet ((row (text n b)
           (format t "~10d ~10,2f ~5,1f%  ~a~%" n (/ b 1d6) (* 100 (/ b (max bytes 1))) text)))
    (loop for (text n b) in rows repeat *rows* do (row text n b))
    (let ((rest (nthcdr *rows* rows)))
      (when rest
        (row (format nil "(~d other types)" (length rest))
             (reduce #'+ rest :key #'second) (reduce #'+ rest :key #'third))))
    (row "total" count bytes)))
