;;;; sbcl --script census.lisp FASL OP SIZE
;;;; Prepare the benchmark's input on the heap. Run one call in an arena
;;;; where nothing is collected and count the objects it leaves behind.
(load (merge-pathnames "bend-op.lisp" *load-truename*))

(defun key (x)
  (typecase x
    (cons 'cons)
    (structure-object (type-of x))
    (string 'string)
    ((simple-array * (*)) 'simple-vector)
    (bignum 'bignum)
    (sb-kernel:closure 'closure)
    (t 'other)))

;; Print struct names without the core package or the imported module hash
;; ($0X<hex>_).
(defun key-text (k)
  (let* ((s (let ((*package* (find-package "BEND.CX"))) (prin1-to-string k)))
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

(defun report-census (op arena)
  (let ((rows nil) (count 0) (bytes 0))
    (maphash (lambda (k v)
               (push (list (key-text k) (car v) (cdr v)) rows)
               (incf count (car v)) (incf bytes (cdr v)))
             (census arena))
    (setf rows (stable-sort (sort rows #'string< :key #'first) #'> :key #'third))
    (format t "crypto ~a: ~,1f MB in the arena, ~d objects~%~%"
            op (/ (sb-vm:arena-bytes-used arena) 1d6) count)
    (format t "~10@a ~12@a ~6@a  ~a~%" "count" "bytes" "share" "type")
    (flet ((row (text n b)
             (format t "~10d ~12d ~5,1f%  ~a~%" n b (* 100 (/ b (max bytes 1))) text)))
      (loop for (text n b) in rows do (row text n b))
      (row "total" count bytes))))

(defvar *keep* nil)
(destructuring-bind (fasl op size) (cdr sb-ext:*posix-argv*)
  (load fasl)
  (multiple-value-bind (prepare call) (bend-op op (parse-integer size))
    ;; Warm up on the heap so first-call caches aren't counted in the arena.
    (funcall call (funcall prepare))
    (sb-ext:gc :full t)
    (let ((input (funcall prepare))
          (arena (sb-vm:new-arena (* 512 1024 1024) (* 512 1024 1024) 16)))
      (setf *keep* (sb-vm:with-arena (arena) (funcall call input)))
      (report-census op arena))))
