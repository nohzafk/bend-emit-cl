;;; Markdown adapter for the shared SBCL driver. The document goes in and the HTML comes back as Lisp strings.
(defun read-markdown-input (path)
  (with-open-file (in path :external-format :ascii)
    (let ((s (make-string (file-length in))))
      (unless (= (read-sequence s in) (length s))
        (error "Short read: ~a" path))
      s)))

(defun split-markdown-parts (text)
  (loop with start = 0
        for end = (position (code-char #x1e) text :start start)
        collect (subseq text start end)
        while end
        do (setf start (1+ end))))

(defun check-markdown-parts (results check)
  (let ((sum 0))
    (dolist (result results (write-to-string sum :base 10 :radix nil))
      (let ((answer (funcall check result)))
        (unless (and (plusp (length answer)) (every #'digit-char-p answer))
          (return answer))
        (setf sum (ldb (byte 32 0) (+ sum (parse-integer answer :radix 10))))))))

(defun benchmark (reps input-path)
  (flet ((bend (name) (symbol-function (find-symbol name "BEND.TEXT-MARKDOWN"))))
    (let ((text (read-markdown-input input-path))
          (render (bend "TO_HTML"))
          (check (bend "CHECK-HTML")))
      (timed "to_html" reps (lambda () text) render check)
      (let ((parts-text (read-markdown-input (concatenate 'string input-path ".parts"))))
        (timed "to_html.parts" reps
               (lambda () (split-markdown-parts parts-text))
               (lambda (parts) (loop for part in parts collect (funcall render part)))
               (lambda (results) (check-markdown-parts results check)))))))
