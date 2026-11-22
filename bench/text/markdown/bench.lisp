;;; Markdown adapter for the shared SBCL driver. The document goes in and the HTML comes back as Lisp strings.
(defun benchmark (reps input-path)
  (flet ((bend (name) (symbol-function (find-symbol name "BEND.TEXT-MARKDOWN"))))
    (let ((text (with-open-file (in input-path :external-format :ascii)
                  (let ((s (make-string (file-length in))))
                    (unless (= (read-sequence s in) (length s))
                      (error "Short read: ~a" input-path))
                    s))))
      (timed "to_html" reps (lambda () text) (bend "TO_HTML") (bend "CHECK-HTML")))))
