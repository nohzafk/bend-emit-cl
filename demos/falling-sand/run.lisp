;; sbcl --load run.lisp   (run.sh emits out/sand.lisp first)
(setf *compile-verbose* nil *compile-print* nil)
(load (compile-file "out/sand.lisp"))
(dolist (f '("sdl3" "world" "scene" "dsl" "main" "park"))
  (load (compile-file (format nil "~a.lisp" f)
                      :output-file (merge-pathnames (format nil "out/~a.fasl" f)))))

;; A REPL for Emacs: the slynk that ships with the installed SLY, so client and
;; server versions match. run.sh finds it; M-x sly-connect, localhost, the port.
(let ((loader (sb-posix:getenv "SLYNK_LOADER"))
      (port (parse-integer (or (sb-posix:getenv "SAND_SLYNK_PORT") "4005"))))
  (when (and loader (plusp (length loader)) (probe-file loader))
    (load loader)
    (funcall (intern "INIT" "SLYNK-LOADER"))
    (funcall (intern "CREATE-SERVER" "SLYNK") :port port :dont-close t)
    (format t "~&slynk: M-x sly-connect RET localhost RET ~a~%" port)))

(let ((label (sb-posix:getenv "SAND_LAW_LABEL"))
      (secs (sb-posix:getenv "SAND_QUIT_AFTER"))
      (seed (sb-posix:getenv "SAND_SEED"))
      (script (sb-posix:getenv "SAND_LOAD")))
  (when label (setf sand-demo::*law-label* label))
  (when secs (setf sand-demo::*quit-after* (parse-integer secs)))
  (when seed (setf sand-demo::*first-seed* (parse-integer seed)))
  (when (sb-posix:getenv "SAND_AUTOPOUR") (setf sand-demo::*autopour* t))
  (when (sb-posix:getenv "SAND_REC") (setf sand-demo::*hud-keys* nil))
  ;; For smoke tests: load a file a second after the window opens, from another
  ;; thread, the way a REPL would.
  (when script
    (sb-thread:make-thread
     (lambda () (sleep 1) (let ((*package* (find-package :sand-demo))) (load script)))
     :name "script")))
(sand-demo:start)
(finish-output)
(sb-ext:exit :code 0 :abort t)  ; slynk's threads would hold a normal exit
