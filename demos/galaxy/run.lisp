;; sbcl --load run.lisp   (run.sh emits out/handshake.lisp and out/galaxy.lisp first)
(setf *compile-verbose* nil *compile-print* nil)
(declaim (sb-ext:muffle-conditions sb-ext:compiler-note))
(load (compile-file "out/handshake.lisp"))
(load (compile-file "out/galaxy.lisp"))
(dolist (f '("server" "sim" "dsl" "park"))
  (load (compile-file (format nil "~a.lisp" f)
                      :output-file (merge-pathnames (format nil "out/~a.fasl" f)))))

;; A REPL for Emacs: M-x sly-connect, localhost, the port.
(let ((loader (sb-posix:getenv "SLYNK_LOADER"))
      (port (parse-integer (or (sb-posix:getenv "GALAXY_SLYNK_PORT") "4006"))))
  (when (and loader (plusp (length loader)) (probe-file loader))
    (load loader)
    (funcall (intern "INIT" "SLYNK-LOADER"))
    (funcall (intern "CREATE-SERVER" "SLYNK") :port port :dont-close t)
    (format t "~&slynk: M-x sly-connect RET localhost RET ~a~%" port)))

(let ((secs (sb-posix:getenv "GALAXY_QUIT_AFTER"))
      (n (sb-posix:getenv "GALAXY_N"))
      (port (galaxy-server:start-server)))
  (when secs (setf galaxy::*quit-after* (parse-integer secs)))
  (when n (setf galaxy:*n* (parse-integer n)))
  ;; For smoke tests: load a file a second after start, from another thread,
  ;; the way a REPL would.
  (let ((script (sb-posix:getenv "GALAXY_SCRIPT")))
    (when script
      (sb-thread:make-thread
       (lambda () (sleep 1) (let ((*package* (find-package :galaxy))) (load script)))
       :name "script")))
  (let ((url (format nil "http://127.0.0.1:~d/" port)))
    (format t "~&galaxy: ~a~%" url)
    (unless (sb-posix:getenv "GALAXY_NO_OPEN")
      (sb-ext:run-program "/usr/bin/open" (list url)))))
(finish-output)
(galaxy:start)
(galaxy-server:stop-server)
(sb-ext:exit :code 0 :abort t)  ; slynk's threads would hold a normal exit
