;;; sbcl --script bench.lisp bend FASL REPS
;;; sbcl --script bench.lisp ironclad LIBS-DIR FASL-DIR REPS
;;; Times each op of bench.sh REPS times, as bench.bend does for the native
;;; build: the emitted hx core (bend), or Ironclad on the same bytes. Prints
;;; "OP TAB MICROSECONDS TAB HASH TAB BYTES-CONSED" per call. Ironclad has
;;; CRC-32, Adler-32 and SipHash; it prints nothing for the other ops.
(defvar *args* (cdr sb-ext:*posix-argv*))
(defvar *lane* (pop *args*))
(defconstant +size+ 16777213)
(defconstant +short-calls+ 100000)

(defun us () (round (get-internal-real-time) (/ internal-time-units-per-second 1000000)))

;; THUNK runs one call and returns its hash as hex.
(defun timed (name reps thunk)
  (sb-ext:gc :full t)
  (dotimes (i reps)
    (let* ((c0 (sb-ext:get-bytes-consed)) (t0 (us)) (hex (funcall thunk)) (t1 (us)))
      (format t "~a~c~d~c~a~c~d~%" name #\Tab (- t1 t0) #\Tab hex #\Tab (- (sb-ext:get-bytes-consed) c0)))))

(defun bend-lane (fasl reps)
  (load fasl)
  (flet ((hx (name) (symbol-function (find-symbol name "BEND.HX"))))
    (let ((input (hx "INPUT")) (run (hx "RUN")) (fst (hx "TUPLE-FST")) (snd (hx "TUPLE-SND"))
          (str (hx "BSTR->STRING")))
      (flet ((op (name code buf)
               ;; a call hands the buffer back beside the hash, as Bend's does
               (timed name reps (lambda ()
                                  (let ((r (funcall run code buf)))
                                    (setf buf (funcall fst r))
                                    (funcall str (funcall snd r)))))))
        (let ((big (funcall input +size+)))
          (loop for name in '("crc32" "adler32" "fnv1a32" "fnv1a64" "xxh32" "xxh64"
                              "siphash13" "siphash24")
                for code from 0 do (op name code big)))
        (op "crc32_short" 8 (funcall input 16))))))

(defun ironclad-lane (libs fasls reps)
  (require :asdf)
  (funcall (intern "INITIALIZE-OUTPUT-TRANSLATIONS" "ASDF")
           `(:output-translations (t (,fasls :**/ :*.*.*)) :ignore-inherited-configuration))
  (dolist (d (directory (concatenate 'string libs "dists/*/software/*/")))
    (push d (symbol-value (intern "*CENTRAL-REGISTRY*" "ASDF"))))
  (let ((*standard-output* (make-broadcast-stream)) (*error-output* (make-broadcast-stream)))
    (funcall (intern "LOAD-SYSTEM" "ASDF") :ironclad))
  (flet ((ic (name) (symbol-function (find-symbol name "IRONCLAD")))
         (bytes (n)
           (let ((v (make-array n :element-type '(unsigned-byte 8))))
             (dotimes (i n v) (setf (aref v i) (mod i 251))))))
    (let ((digest (ic "DIGEST-SEQUENCE")) (hex (ic "BYTE-ARRAY-TO-HEX-STRING"))
          (make-mac (ic "MAKE-MAC")) (update-mac (ic "UPDATE-MAC")) (produce-mac (ic "PRODUCE-MAC"))
          (big (bytes +size+)) (small (bytes 16))
          (key (make-array 16 :element-type '(unsigned-byte 8) :initial-element 0)))
      (timed "crc32" reps (lambda () (funcall hex (funcall digest :crc32 big))))
      (timed "adler32" reps (lambda () (funcall hex (funcall digest :adler32 big))))
      ;; the MAC is the hash's eight bytes, lowest first
      (flet ((siphash (name compression-rounds finalization-rounds)
               (timed name reps
                      (lambda ()
                        (let ((mac (funcall make-mac :siphash key
                                            :compression-rounds compression-rounds
                                            :finalization-rounds finalization-rounds)))
                          (funcall update-mac mac big)
                          (funcall hex (reverse (funcall produce-mac mac))))))))
        (siphash "siphash13" 1 3)
        (siphash "siphash24" 2 4))
      (timed "crc32_short" reps
             (lambda ()
               (let ((d nil))
                 (dotimes (i +short-calls+) (setf d (funcall digest :crc32 small)))
                 (funcall hex d)))))))

(cond ((string= *lane* "bend") (bend-lane (first *args*) (parse-integer (second *args*))))
      ((string= *lane* "ironclad")
       (ironclad-lane (first *args*) (second *args*) (parse-integer (third *args*))))
      (t (error "lane is bend or ironclad, not ~a" *lane*)))
(finish-output)
