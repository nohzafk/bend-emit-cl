;;;; The inputs of every workload, generated from fixed seeds: the same strings
;;;; on every run and every machine. Load with :external-format :utf-8.

(defvar *seed* 1)
(declaim (type (unsigned-byte 31) *seed*))

;; A number in [0, m) from a 31-bit linear congruential generator.
(defun rnd (m)
  (setf *seed* (mod (+ (* *seed* 1103515245) 12345) 2147483648))
  (mod (ash *seed* -8) m))

(defun pick (v) (svref v (rnd (length v))))
(defun per-mille (k) (< (rnd 1000) k))
(defun between (lo hi) (+ lo (rnd (1+ (- hi lo)))))

(defmacro with-seed ((seed) &body body)
  `(let ((*seed* ,seed)) ,@body))

(defmacro collecting-string ((o) &body body)
  `(let ((buf (make-array 0 :element-type 'character :adjustable t :fill-pointer 0)))
     (with-output-to-string (,o buf) ,@body)
     (coerce buf 'simple-string)))

(defparameter *words*
  #("the" "a" "of" "to" "and" "in" "is" "it" "that" "for" "on" "with" "as" "this"
    "function" "value" "string" "list" "record" "parser" "buffer" "loop" "call"
    "returns" "reads" "writes" "each" "every" "result" "input" "output" "byte"
    "character" "field" "row" "table" "heading" "module" "package" "type" "error"
    "test" "case" "pass" "emit" "arena" "heap" "copy" "slice" "rope" "node" "frame"
    "stack" "tail" "pair" "count" "index" "length" "first" "last" "next" "before"
    "after" "when" "where" "which" "not" "only" "once" "twice" "again" "still"
    "café" "naïve" "über" "façade" "Straße" "résumé" "日本語" "данные" "λ" "→" "—"
    "€" "π" "✓" "🎉" "Ωmega" "ﬁle" "½"))

(defun write-words (o n)
  (dotimes (i n)
    (when (> i 0) (write-char #\Space o))
    (write-string (pick *words*) o)))

(defun sentence (o)
  (let ((w (pick *words*)))
    (write-char (char-upcase (char w 0)) o)
    (write-string w o :start 1))
  (write-char #\Space o)
  (write-words o (between 3 18))
  (write-char (pick #(#\. #\. #\. #\. #\? #\! #\:)) o))

;;; ---- JSON: records shaped like a log of messages and tool calls ----

;; Prose with what a log line carries: newlines, tabs, quotes, backslashes,
;; paths, code, and characters outside ASCII.
(defun prose (len)
  (collecting-string (o)
    (loop while (< (fill-pointer buf) len)
          do (let ((k (rnd 100)))
               (cond ((< k 60) (sentence o) (write-char #\Space o))
                     ((< k 72) (write-char #\Newline o))
                     ((< k 76) (format o "\"~a ~a\" " (pick *words*) (pick *words*)))
                     ((< k 80) (format o "C:\\Users\\~a\\~a.txt " (pick *words*) (pick *words*)))
                     ((< k 84) (format o "/usr/local/~a/~a " (pick *words*) (pick *words*)))
                     ((< k 90) (format o "~%    (format t \"~~a: ~~s~~%\" '~a \"~a\\n\")~%"
                                       (pick *words*) (pick *words*)))
                     ((< k 93) (write-char #\Tab o))
                     ((< k 96) (format o "{\"~a\": [~d, ~d]} " (pick *words*) (rnd 100) (rnd 1000)))
                     (t (format o "x~d=~d; " (rnd 10) (rnd 100000))))))))

(defun json-string (o s)
  (write-char #\" o)
  (loop for c across s
        for code = (char-code c)
        do (case c
             (#\" (write-string "\\\"" o))
             (#\\ (write-string "\\\\" o))
             (#\Newline (write-string "\\n" o))
             (#\Tab (write-string "\\t" o))
             (#\Return (write-string "\\r" o))
             (t (cond ((< code 32) (format o "\\u~4,'0x" code))
                      ;; a character outside ASCII, as itself or as an escape
                      ((and (> code 127) (per-mille 300))
                       (if (< code #x10000)
                           (format o "\\u~4,'0x" code)
                           (let ((v (- code #x10000)))
                             (format o "\\u~4,'0x\\u~4,'0x"
                                     (+ #xD800 (ash v -10)) (+ #xDC00 (logand v #x3FF))))))
                      (t (write-char c o))))))
  (write-char #\" o))

(defun json-number (o)
  (case (rnd 8)
    (0 (format o "~d" (rnd 100)))
    (1 (format o "-~d" (rnd 100000)))
    (2 (format o "~d" (* (rnd 1000000) (rnd 1000000))))
    (3 (format o "~d.~3,'0d" (rnd 1000) (rnd 1000)))
    (4 (format o "-0.~d" (between 1 99)))
    (5 (format o "~d.~de-~d" (between 1 9) (rnd 100) (between 1 12)))
    (6 (format o "~dE+~d" (between 1 9) (between 1 30)))
    (t (write-string "0" o))))

(defparameter *keys*
  #("id" "name" "path" "kind" "status" "count" "offset" "limit" "pattern" "flags"
    "enabled" "items" "meta" "options" "children" "value" "description" "étiquette"
    "ключ" "名前" "x-trace" "$ref" "a b" "back\\slash" "quote\"d"))

;; A value nested at most depth deeper.
(defun json-value (o depth)
  (let ((k (if (> depth 0) (rnd 10) (rnd 6))))
    (case k
      ((0 1) (json-string o (collecting-string (s) (write-words s (between 1 6)))))
      (2 (json-number o))
      (3 (write-string (pick #("true" "false")) o))
      (4 (write-string "null" o))
      (5 (json-string o (prose (between 20 200))))
      ((6 7) (json-object o (1- depth) (between 0 6)))
      (t (write-char #\[ o)
         (dotimes (i (between 0 6))
           (when (> i 0) (write-char #\, o))
           (json-value o (1- depth)))
         (write-char #\] o)))))

(defun json-object (o depth n)
  (write-char #\{ o)
  (let ((used nil))
    (dotimes (i n)
      (when (> i 0) (write-char #\, o))
      (let ((k (loop for k = (pick *keys*) unless (member k used) return k)))
        (push k used)
        (json-string o k))
      (write-char #\: o)
      (json-value o depth)))
  (write-char #\} o))

;; One record of about size characters, as one line.
(defun json-record (i size)
  (collecting-string (o)
    (format o "{\"type\":~a,\"seq\":~d,\"id\":\"msg_~8,'0x\",\"ts\":\"2025-~2,'0d-~2,'0dT~2,'0d:~2,'0d:~2,'0d.~3,'0dZ\",\"parent\":~a,\"ok\":~a,"
            (pick #("\"user\"" "\"assistant\"" "\"tool\"" "\"system\""))
            i (rnd 4294967) (between 1 12) (between 1 28) (rnd 24) (rnd 60) (rnd 60) (rnd 1000)
            (if (per-mille 200) "null" (format nil "\"msg_~8,'0x\"" (rnd 4294967)))
            (pick #("true" "false")))
    (write-string "\"message\":{\"role\":\"assistant\",\"content\":[" o)
    (let* ((parts (between 1 4)) (each (floor (* size 3) (* 4 parts))))
      (dotimes (p parts)
        (when (> p 0) (write-char #\, o))
        (if (per-mille 650)
            (progn (write-string "{\"type\":\"text\",\"text\":" o)
                   (json-string o (prose each))
                   (write-char #\} o))
            (progn (format o "{\"type\":\"tool_use\",\"name\":~s,\"input\":"
                           (pick #("grep" "read" "edit" "bash" "write")))
                   (json-object o 4 (between 2 6))
                   (write-char #\} o)))))
    (format o "]},\"usage\":{\"input_tokens\":~d,\"output_tokens\":~d,\"ratio\":0.~3,'0d,\"cache\":{\"read\":~d,\"write\":~d}},"
            (rnd 200000) (rnd 8000) (rnd 1000) (rnd 100000) (rnd 5000))
    (write-string "\"tags\":[" o)
    (dotimes (k (between 0 4))
      (when (> k 0) (write-char #\, o))
      (json-string o (pick *words*)))
    (write-string "],\"scores\":[" o)
    (dotimes (k (between 0 5))
      (when (> k 0) (write-char #\, o))
      (json-number o))
    (write-string "],\"extra\":" o)
    (json-object o 3 (between 1 5))
    (write-char #\} o)))

(defun json-lines ()
  (with-seed (20250101)
    (loop for i below 224
          collect (json-record i (let ((k (rnd 100)))
                                   (cond ((< k 70) (between 300 3000))
                                         ((< k 95) (between 3000 12000))
                                         (t (between 12000 50000))))))))

(defun json-doc (lines)
  (collecting-string (o)
    (write-char #\[ o)
    (loop for l in lines for i from 0
          do (when (> i 0) (write-char #\, o))
             (write-string l o))
    (write-char #\] o)))

;;; ---- Markdown ----

(defun md-inline (o n)
  (dotimes (i n)
    (when (> i 0) (write-char #\Space o))
    (let ((k (rnd 100)))
      (cond ((< k 78) (write-string (pick *words*) o))
            ((< k 83) (format o "*~a*" (pick *words*)))
            ((< k 87) (format o "**~a ~a**" (pick *words*) (pick *words*)))
            ((< k 89) (format o "_~a_" (pick *words*)))
            ((< k 94) (format o "`~a(~a)`" (pick *words*) (pick #("x" "\"s\"" "a < b" "1, 2"))))
            ((< k 98) (format o "[~a ~a](https://example.org/~a/~d)"
                              (pick *words*) (pick *words*) (pick #("docs" "api" "guide")) (rnd 100)))
            (t (format o "~a & ~a" (pick *words*) (pick *words*)))))))

(defun md-paragraph (o)
  (dotimes (s (between 1 5))
    (when (> s 0) (write-char (if (per-mille 200) #\Newline #\Space) o))
    (md-inline o (between 4 20))
    (write-char #\. o))
  (format o "~%~%"))

(defun md-list (o ordered)
  (dotimes (i (between 2 7))
    (if ordered (format o "~d. " (1+ i)) (write-string "- " o))
    (md-inline o (between 2 12))
    (terpri o)
    (when (per-mille 250)
      (dotimes (j (between 1 3))
        (write-string "  - " o)
        (md-inline o (between 2 8))
        (terpri o))))
  (terpri o))

(defun md-code (o)
  (format o "```~a~%" (pick #("lisp" "sh" "json" "")))
  (dotimes (i (between 2 10))
    (format o "~a(~a ~a \"~a\") ; < & >~%" (make-string (* 2 (rnd 4)) :initial-element #\Space)
            (pick *words*) (pick *words*) (pick *words*)))
  (format o "```~%~%"))

(defun md-quote (o)
  (dotimes (i (between 1 3))
    (write-string "> " o)
    (md-inline o (between 5 15))
    (terpri o))
  (terpri o))

(defun md-doc (n)
  (with-seed (424242)
    (let ((s (collecting-string (o)
               (loop while (< (fill-pointer buf) n)
                     do (format o "~a " (pick #("#" "##" "##" "###" "###" "###")))
                        (md-inline o (between 2 6))
                        (format o "~%~%")
                        (dotimes (b (between 2 6))
                          (let ((k (rnd 100)))
                            (cond ((< k 55) (md-paragraph o))
                                  ((< k 70) (md-list o nil))
                                  ((< k 80) (md-list o t))
                                  ((< k 93) (md-code o))
                                  (t (md-quote o)))))))))
      (subseq s 0 n))))

;;; ---- CSV ----

(defun csv-table (rows seed)
  (with-output-to-string (o)
    (with-seed (seed)
      (dotimes (r rows)
        (dotimes (c 8)
          (when (> c 0) (write-char #\, o))
          (case (rnd 4)
            (0 (format o "~d" (rnd 1000000)))
            (1 (format o "\"name ~d, with \"\"quote\"\"\"" (rnd 1000)))
            (t (format o "field~d-~d" c (rnd 100000)))))
        (write-char #\Return o) (write-char #\Newline o)))))

;;; ---- Workloads ----

;; The workloads of a core, in order: (name . inputs), each input one call.
(defun workloads (core)
  (cond
    ((string= core "json")
     (let ((ls (json-lines)))
       (list (cons "json-doc" (list (json-doc ls)))
             (cons "json-lines" ls))))
    ((string= core "md")
     (let ((d (md-doc 300000)))
       (list (cons "md-doc" (list d))
             (cons "md-chunks" (loop for i from 0 below (- (length d) 4000) by 4000
                                     collect (subseq d i (+ i 4000)))))))
    ((string= core "csv")
     (list (cons "csv-table" (list (csv-table 12000 12345)))
           (cons "csv-rows" (loop for i below 400 collect (csv-table 30 (+ 1 i))))))
    (t (error "no core ~a: json, md or csv" core))))

;; The core's function each input is passed to.
(defun core-function (core)
  (let ((pkg (or (find-package (string-upcase (format nil "bend.~a" core)))
                 (error "package bend.~a is not loaded" core))))
    (symbol-function (find-symbol (if (string= core "md") "HTML" "ROUNDTRIP") pkg))))

;; The workload a census name means: a workload's own name, or a core's name
;; for its first workload.
(defun find-workload (name)
  (let* ((core (subseq name 0 (or (position #\- name) (length name))))
         (ws (workloads core)))
    (values (if (position #\- name)
                (or (assoc name ws :test #'string=) (error "no workload ~a" name))
                (first ws))
            core)))

;; FNV-1a, 64 bits, over the code points of every output and a separator.
(defun outputs-hash (outs)
  (let ((h #xcbf29ce484222325))
    (declare (type (unsigned-byte 64) h))
    (flet ((mix (x) (setf h (logand (* (logxor h x) #x100000001b3) #xFFFFFFFFFFFFFFFF))))
      (dolist (s outs)
        (loop for c across s do (mix (char-code c)))
        (mix #x110000)))
    (format nil "~16,'0x" h)))
