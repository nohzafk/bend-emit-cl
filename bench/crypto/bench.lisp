;;; sbcl --script bench.lisp bend FASL REPS OP SIZE
;;; sbcl --script bench.lisp ironclad LIBS-DIR FASL-DIR REPS OP SIZE
;;; Times op OP on SIZE bytes REPS times, as bench.bend does for the native
;;; build: the emitted cx core (bend), or Ironclad on the same bytes. Prints
;;; "OP TAB MICROSECONDS TAB DIGEST TAB BYTES-CONSED" per call, DIGEST being
;;; the op's answer in hex. Ironclad has no BLAKE3 and no ChaCha20-Poly1305;
;;; for them, the ironclad lane prints nothing.
(defvar *args* (cdr sb-ext:*posix-argv*))
(defvar *lane* (pop *args*))

(defun us () (round (get-internal-real-time) (/ internal-time-units-per-second 1000000)))

;; PREPARE makes the input of one call, OP is the call, CHECK turns its result
;; into the digest as hex. Only OP is timed.
(defun timed (name reps prepare op check)
  (sb-ext:gc :full t)
  (dotimes (i reps)
    (let* ((input (funcall prepare))
           (c0 (sb-ext:get-bytes-consed))
           (t0 (us))
           (result (funcall op input))
           (t1 (us))
           (bytes (- (sb-ext:get-bytes-consed) c0)))
      (format t "~a~c~d~c~a~c~d~%" name #\Tab (- t1 t0) #\Tab (funcall check result) #\Tab bytes))))

;; op: the input cx.bend builds for it, and the check that turns its digest into hex
(defparameter *bend-ops*
  '(("sha256" "INPUT-LIST" "CHECK-BYTES")
    ("sha256.packed" "INPUT-BE" "CHECK-BE8")
    ("sha512" "INPUT-LIST" "CHECK-BYTES")
    ("sha3_256" "INPUT-LIST" "CHECK-BYTES")
    ("blake2b" "INPUT-LE" "CHECK-LE16")
    ("blake2s" "INPUT-LE" "CHECK-LE8")
    ("blake3" "INPUT-LE" "CHECK-LE8")
    ("chacha20" "INPUT-ARGS" "CHECK-CIPHER")
    ("poly1305" "INPUT-ARGS" "CHECK-MAC")
    ("chacha20poly1305" "INPUT-ARGS" "CHECK-AEAD")
    ("aes256" "INPUT-BLOCKS" "CHECK-AES")
    ("aes256gcm" "INPUT-ARGS" "CHECK-AEAD")
    ("hmac_sha256" "INPUT-ARGS" "CHECK-BYTES")))

(defun bend-lane (fasl reps op size)
  (load fasl)
  (flet ((cx (name) (symbol-function (find-symbol name "BEND.CX"))))
    (destructuring-bind (input check) (or (cdr (assoc op *bend-ops* :test #'string=))
                                          (error "no op ~a" op))
      (let ((input (cx input)))
        (timed op reps (lambda () (funcall input size))
               (cx (concatenate 'string "OP-" (substitute #\- #\. (string-upcase op))))
               (cx check))))))

;; op: Ironclad's digest of the same algorithm
(defparameter *ironclad-ops*
  '(("sha256" . "SHA256") ("sha256.packed" . "SHA256") ("sha512" . "SHA512")
    ("sha3_256" . "SHA3/256") ("blake2b" . "BLAKE2") ("blake2s" . "BLAKE2S")))

;; The ciphers and MACs Ironclad has as cx.bend's ops use them. Ironclad has no
;; ChaCha20-Poly1305 of RFC 8439, so that op has no Ironclad lane.
(defparameter *ironclad-ciphers* '("chacha20" "poly1305" "aes256" "aes256gcm" "hmac_sha256"))

(defun ic (name) (symbol-function (find-symbol name "IRONCLAD")))

;; Bytes 0, 1, ..., n - 1, as cx.bend's counting.
(defun counting (n)
  (let ((v (make-array n :element-type '(unsigned-byte 8))))
    (dotimes (i n v) (setf (aref v i) i))))

(defun hex (v) (funcall (ic "BYTE-ARRAY-TO-HEX-STRING") v))

;; FIRST:LAST, the first and last 16 bytes of a ciphertext, as cx.bend's ends.
(defun ends (v)
  (format nil "~a:~a" (hex (subseq v 0 16)) (hex (subseq v (- (length v) 16)))))

;; The call of OP on MSG with cx.bend's key, nonce and associated data, and
;; the check that turns its result into cx.bend's hex. The call makes the
;; cipher, MAC or mode from the key and nonce, then runs it over the message.
(defun ironclad-cipher (op)
  (let ((key (counting 32)) (nonce (counting 12)) (aad (counting 13)))
    (flet ((new-output (msg) (make-array (length msg) :element-type '(unsigned-byte 8)))
           (mac (kind &rest args)
             (lambda (msg)
               (let ((m (apply (ic "MAKE-MAC") kind key args)))
                 (funcall (ic "UPDATE-MAC") m msg)
                 (funcall (ic "PRODUCE-MAC") m)))))
      (cond
        ((string= op "chacha20")
         ;; Block counter 1, as op.chacha20: the keystream from byte 64.
         (values (lambda (msg)
                   (let ((c (funcall (ic "MAKE-CIPHER") :chacha :key key :mode :stream
                                     :initialization-vector nonce))
                         (out (new-output msg)))
                     (funcall (ic "KEYSTREAM-POSITION") c 64)
                     (funcall (ic "ENCRYPT") c msg out)
                     out))
                 #'ends))
        ((string= op "aes256")
         (values (lambda (msg)
                   (let ((c (funcall (ic "MAKE-CIPHER") :aes :key key :mode :ecb))
                         (out (new-output msg)))
                     (funcall (ic "ENCRYPT") c msg out)
                     out))
                 #'ends))
        ((string= op "aes256gcm")
         (values (lambda (msg)
                   (let* ((m (funcall (ic "MAKE-AUTHENTICATED-ENCRYPTION-MODE") :gcm
                                      :cipher-name :aes :key key :initialization-vector nonce))
                          (ct (funcall (ic "ENCRYPT-MESSAGE") m msg :associated-data aad)))
                     (cons ct (funcall (ic "PRODUCE-TAG") m))))
                 (lambda (r) (format nil "~a:~a" (ends (car r)) (hex (cdr r))))))
        ((string= op "poly1305") (values (mac :poly1305) #'hex))
        ((string= op "hmac_sha256") (values (mac :hmac :sha256) #'hex))))))

(defun ironclad-lane (libs fasls reps op size)
  (let ((digest-name (cdr (assoc op *ironclad-ops* :test #'string=)))
        (cipher (member op *ironclad-ciphers* :test #'string=)))
    (unless (or digest-name cipher) (return-from ironclad-lane nil))
    (require :asdf)
    (funcall (intern "INITIALIZE-OUTPUT-TRANSLATIONS" "ASDF")
             `(:output-translations (t (,fasls :**/ :*.*.*)) :ignore-inherited-configuration))
    (dolist (d (directory (concatenate 'string libs "dists/*/software/*/")))
      (push d (symbol-value (intern "*CENTRAL-REGISTRY*" "ASDF"))))
    (let ((*standard-output* (make-broadcast-stream)) (*error-output* (make-broadcast-stream)))
      (funcall (intern "LOAD-SYSTEM" "ASDF") :ironclad))
    (let ((bytes (make-array size :element-type '(unsigned-byte 8))))
      (dotimes (i size) (setf (aref bytes i) (mod i 251)))
      (if cipher
          (multiple-value-bind (call check) (ironclad-cipher op)
            (timed op reps (lambda () bytes) call check))
          (let ((digest (ic "DIGEST-SEQUENCE"))
                (algorithm (intern digest-name "KEYWORD")))
            (timed op reps (lambda () bytes) (lambda (b) (funcall digest algorithm b)) #'hex))))))

(cond ((string= *lane* "bend")
       (destructuring-bind (fasl reps op size) *args*
         (bend-lane fasl (parse-integer reps) op (parse-integer size))))
      ((string= *lane* "ironclad")
       (destructuring-bind (libs fasls reps op size) *args*
         (ironclad-lane libs fasls (parse-integer reps) op (parse-integer size))))
      (t (error "lane is bend or ironclad, not ~a" *lane*)))
(finish-output)
