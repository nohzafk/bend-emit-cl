;;; sbcl --script drive.lisp FASL < cases.tsv > got.tsv
;;; Loads the emitted rx core and prints its four answers per case, as main.bend does.
(setf sb-impl::*default-external-format* :utf-8)
(load (second sb-ext:*posix-argv*))

(defun octets (s)
  (map 'string #'code-char (sb-ext:string-to-octets s :external-format :utf-8)))

(let ((in (sb-sys:make-fd-stream 0 :input t :external-format :utf-8 :buffering :full))
      (out (sb-sys:make-fd-stream 1 :output t :external-format :utf-8 :buffering :full)))
  (loop for line = (read-line in nil) while line do
    (let* ((tab (position #\Tab line))
           (pat (subseq line 0 tab))
           (txt (subseq line (1+ tab)))
           (oct (octets txt)))
      (format out "~a~c~a~c~a~c~a~%"
              (bend.rx:scan pat txt) #\Tab (bend.rx:scanb pat oct) #\Tab
              (bend.rx:hit pat txt) #\Tab (bend.rx:hitb pat oct))))
  (finish-output out))
