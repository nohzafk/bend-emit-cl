;;; JSON adapter for the shared SBCL driver. ADTs stay in emitted form.
(defun json-read-text (path)
  (with-open-file (in path :external-format :ascii)
    (let ((s (make-string (file-length in))))
      (unless (= (read-sequence s in) (length s))
        (error "Short read: ~a" path))
      s)))

(defun json-prepare-parts (text prepare)
  (loop for start = 0 then (1+ end)
        for end = (position (code-char #x1e) text :start start)
        collect (funcall prepare (subseq text start end))
        while end))

(defun json-check-parts (results check)
  (loop with sum = 0
        for result in results
        for answer = (funcall check result)
        for n = (ignore-errors (parse-integer answer))
        unless n return answer
        do (setf sum (ldb (byte 32 0) (+ sum n)))
        finally (return (write-to-string sum :base 10 :radix nil))))

(defun benchmark (reps input-path)
  (flet ((bend (name) (symbol-function (find-symbol name "BEND.TEXT-JSON"))))
    (let ((text (json-read-text input-path))
          (parts (json-read-text (concatenate 'string input-path ".parts")))
          (pack (bend "INPUT-BYTES"))
          (parse (bend "PARSE-BYTES"))
          (value (bend "BEND-SOME-VALUE"))
          (encode (bend "ENCODE-BYTES"))
          (check-parse (bend "CHECK-PARSE"))
          (check-encode (bend "CHECK-ENCODE")))
      (labels ((bytes () (funcall pack text))
               (parsed () (funcall value (funcall parse (bytes))))
               (parse-inputs () (json-prepare-parts parts pack))
               (encode-inputs ()
                 (json-prepare-parts parts (lambda (s) (funcall value (funcall parse (funcall pack s)))))))
        (timed "parse.bytes" reps #'bytes parse check-parse)
        (timed "unique.keys" reps #'parsed (bend "UNIQUE-KEYS") (bend "CHECK-UNIQUE"))
        (timed "encode.bytes" reps #'parsed encode check-encode)
        (timed "parse.parts" reps #'parse-inputs
               (lambda (inputs) (loop for input in inputs collect (funcall parse input)))
               (lambda (results) (json-check-parts results check-parse)))
        (timed "encode.parts" reps #'encode-inputs
               (lambda (inputs) (loop for input in inputs collect (funcall encode input)))
               (lambda (results) (json-check-parts results check-encode)))))))
