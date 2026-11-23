;; Load the compiled out/handshake.lisp before loading or compiling this file.
(eval-when (:compile-toplevel :load-toplevel :execute)
  (require :sb-bsd-sockets)
  (require :sb-posix))

(defpackage :galaxy-server
  (:use :cl)
  (:export :start-server :stop-server :ws-send-binary :ws-send-text :client-connected-p
           :*on-message*))
(in-package :galaxy-server)

(deftype octets () '(simple-array (unsigned-byte 8) (*)))
(defvar *demo-root*
  #.(make-pathname :name nil :type nil
                   :defaults (or *compile-file-truename* *load-truename*)))
(defvar *on-message* nil "If set globally, called with each complete text message on the reader thread.")
(defvar *server* nil)
(defvar *state-lock* (sb-thread:make-mutex :name "galaxy state"))
(defvar *write-lock* (sb-thread:make-mutex :name "galaxy writes"))
(defvar *frame-header* (make-array 10 :element-type '(unsigned-byte 8)))
(defconstant +max-message+ (* 1024 1024))

(defstruct server listener root accept-thread readers active stopping)
(defstruct connection socket stream thread retired)

;; Caller holds the state lock. Shutdown wakes a blocked reader or writer;
;; only the reader closes the descriptor, once it holds the write lock.
(defun retire (server connection)
  (when (eq connection (server-active server))
    (setf (server-active server) nil))
  (unless (connection-retired connection)
    (setf (connection-retired connection) t)
    (ignore-errors (sb-bsd-sockets:socket-shutdown (connection-socket connection)
                                                   :direction :io))))

(defun client-connected-p ()
  (sb-thread:with-mutex (*state-lock*)
    (and *server* (not (null (server-active *server*))))))

;; Frames bypass the fd-stream: its output path allocates on every write, and
;; a frame per simulation step must not. The stream carries only the HTTP
;; response before the upgrade, flushed before any frame is written.
(defun write-fd (connection octets end)
  (declare (type octets octets) (type (unsigned-byte 62) end))
  (let ((fd (sb-bsd-sockets:socket-file-descriptor (connection-socket connection)))
        (done 0))
    (declare (type fixnum fd) (type (unsigned-byte 62) done))
    (sb-sys:with-pinned-objects (octets)
      (loop while (< done end)
            ;; write(2) through alien-funcall: the pointer stays unboxed,
            ;; where passing it to sb-unix:unix-write would box it.
            do (let ((n (sb-alien:alien-funcall
                         (sb-alien:extern-alien "write" (function sb-alien:long sb-alien:int
                                                                  sb-sys:system-area-pointer
                                                                  sb-alien:unsigned-long))
                         fd (sb-sys:sap+ (sb-sys:vector-sap octets) done) (- end done))))
                 (cond ((plusp n) (incf done n))
                       ((= (sb-alien:get-errno) sb-unix:eintr))
                       (t (error 'stream-error :stream (connection-stream connection)))))))))

(defun write-frame (connection opcode payload end)
  (declare (type octets payload) (type (unsigned-byte 63) end)
           (type (unsigned-byte 4) opcode))
  (let ((header *frame-header*))
    (declare (type octets header))
    (setf (aref header 0) (logior #x80 opcode))
    (let ((header-end
            (cond ((< end 126)
                   (setf (aref header 1) end)
                   2)
                  ((<= end #xffff)
                   (setf (aref header 1) 126
                         (aref header 2) (ldb (byte 8 8) end)
                         (aref header 3) (ldb (byte 8 0) end))
                   4)
                  (t
                   (setf (aref header 1) 127)
                   (dotimes (i 8)
                     (setf (aref header (+ 2 i))
                           (ldb (byte 8 (* 8 (- 7 i))) end)))
                   10))))
      (write-fd connection header header-end)
      (write-fd connection payload end))))

(defun send-frame (opcode payload end &optional expected)
  (sb-thread:with-mutex (*write-lock*)
    (multiple-value-bind (server connection)
        (sb-thread:with-mutex (*state-lock*)
          (values *server* (when *server* (server-active *server*))))
      (when (and connection (or (null expected) (eq expected connection)))
        (handler-case
            (progn (write-frame connection opcode payload end) t)
          (stream-error ()
            (sb-thread:with-mutex (*state-lock*) (retire server connection))
            nil))))))

(defun ws-send-binary (octets end)
  "Send OCTETS[0,END) synchronously. Return NIL if there is no live client."
  (check-type octets octets)
  (check-type end (integer 0 #.most-positive-fixnum))
  (assert (<= end (length octets)))
  (send-frame 2 octets end))

(defun ws-send-text (string)
  "Send STRING as one text message. It conses; use it for rare messages, not frames."
  (let ((octets (sb-ext:string-to-octets string :external-format :utf-8)))
    (send-frame 1 octets (length octets))))

(defun read-http-line (stream)
  (let ((line (make-array 0 :element-type 'character :adjustable t :fill-pointer 0)))
    (loop repeat 8192
          for byte = (read-byte stream nil)
          do (cond ((null byte) (return-from read-http-line nil))
                   ((= byte 13)
                    (return-from read-http-line
                      (when (eql (read-byte stream nil) 10) line)))
                   ((or (= byte 9) (<= 32 byte 126))
                    (vector-push-extend (code-char byte) line))
                   (t (return-from read-http-line nil))))))

(defun read-headers (stream)
  (loop repeat 64
        with headers = nil
        for line = (read-http-line stream)
        for colon = (and line (position #\: line))
        do (cond ((null line) (return (values nil nil)))
                 ((zerop (length line)) (return (values headers t)))
                 ((not colon) (return (values nil nil)))
                 (t (push (cons (subseq line 0 colon)
                                (string-trim '(#\Space #\Tab) (subseq line (1+ colon))))
                          headers)))))

(defun header (name headers)
  (cdr (assoc name headers :test #'string-equal)))

(defun header-token-p (token value)
  (when value
    (loop for start = 0 then (1+ end)
          for end = (position #\, value :start start)
          thereis (string-equal token (string-trim '(#\Space #\Tab)
                                                   (subseq value start end)))
          while end)))

(defun http-lines (stream &rest lines)
  (dolist (line lines)
    (write-sequence (sb-ext:string-to-octets line :external-format :ascii) stream)
    (write-byte 13 stream)
    (write-byte 10 stream))
  (finish-output stream))

(defun http-error (stream status)
  (http-lines stream status "Content-Length: 0" "Connection: close" ""))

(defun content-type (path)
  (cdr (assoc (pathname-type path)
              '(("html" . "text/html") ("js" . "text/javascript")
                ("mjs" . "text/javascript") ("css" . "text/css")
                ("json" . "application/json") ("png" . "image/png"))
              :test #'equalp)))

(defun serve-file (stream root path)
  (unless (or (search ".." path) (find #\% path) (find #\\ path)
              (find #\* path))
    (let* ((three (eql 0 (search "/three/" path)))
           (base (merge-pathnames (if three "node_modules/three/" "web/") root))
           (suffix (cond (three (subseq path 7))
                         ((string= path "/") "index.html")
                         (t (subseq path 1))))
           (file (merge-pathnames (concatenate 'string "./" suffix) base))
           (type (content-type file)))
      ;; A symlink must not turn a static URL into a read outside its tree.
      (when (and type (not (wild-pathname-p file)))
        (let ((real-base (ignore-errors (truename base)))
              (real-file (ignore-errors (truename file))))
          (when (and real-base real-file
                     (eql 0 (search (namestring real-base) (namestring real-file))))
            (with-open-file (in real-file :element-type '(unsigned-byte 8)
                                         :if-does-not-exist nil)
              (when in
                (http-lines stream "HTTP/1.1 200 OK" (format nil "Content-Type: ~a" type)
                            (format nil "Content-Length: ~d" (file-length in))
                            "Connection: close" "")
                (let ((buffer (make-array 16384 :element-type '(unsigned-byte 8))))
                  (loop for end = (read-sequence buffer in)
                        while (plusp end) do (write-sequence buffer stream :end end)))
                (finish-output stream)
                (return-from serve-file))))))))
  (http-error stream "HTTP/1.1 404 Not Found"))

(defun ws-fail (connection code)
  (let ((payload (make-array 2 :element-type '(unsigned-byte 8)
                              :initial-contents (list (ldb (byte 8 8) code)
                                                      (ldb (byte 8 0) code)))))
    (send-frame 8 payload 2 connection))
  (throw 'websocket-ended nil))

(defun ws-read-frame (connection)
  (let* ((stream (connection-stream connection))
         (first (read-byte stream))
         (second (read-byte stream))
         (fin (logbitp 7 first))
         (opcode (logand first 15))
         (marker (logand second 127))
         (control (>= opcode 8)))
    (unless (and (zerop (logand first #x70)) (logbitp 7 second)
                 (member opcode '(0 1 2 8 9 10))
                 (or (not control) (and fin (<= marker 125))))
      (ws-fail connection 1002))
    (let ((length (case marker
                    ((126 127)
                     (loop repeat (if (= marker 126) 2 8)
                           for byte = (read-byte stream)
                           for n = byte then (logior (ash n 8) byte)
                           finally (return n)))
                    (otherwise marker))))
      (when (or (and (= marker 126) (< length 126))
                (and (= marker 127) (not (<= 65536 length (1- (ash 1 63))))))
        (ws-fail connection 1002))
      (when (> length +max-message+) (ws-fail connection 1009))
      (let ((mask (make-array 4 :element-type '(unsigned-byte 8)))
            (payload (make-array length :element-type '(unsigned-byte 8))))
        (unless (and (= 4 (read-sequence mask stream))
                     (= length (read-sequence payload stream)))
          (throw 'websocket-ended nil))
        (dotimes (i length)
          (setf (aref payload i) (logxor (aref payload i) (aref mask (logand i 3)))))
        (values opcode fin payload)))))

(defun ws-text (connection payload &optional (start 0))
  (handler-case (sb-ext:octets-to-string payload :external-format :utf-8 :start start)
    (sb-int:character-decoding-error () (ws-fail connection 1007))))

(defun read-websocket (connection)
  (catch 'websocket-ended
    (let ((parts nil) (size 0))
      (loop
        (multiple-value-bind (opcode fin payload) (ws-read-frame connection)
          (case opcode
            ((0 1)
             (unless (eq (zerop opcode) (not (null parts))) (ws-fail connection 1002))
             (incf size (length payload))
             (when (> size +max-message+) (ws-fail connection 1009))
             (cond ((not fin) (push payload parts))
                   (t (let* ((message (if parts
                                          (apply #'concatenate 'octets
                                                 (nreverse (cons payload parts)))
                                          payload))
                             (text (ws-text connection message)))
                        (setf parts nil size 0)
                        (when *on-message* (funcall *on-message* text))))))
            (2 (ws-fail connection 1003))
            (8 (case (length payload)
                 (1 (ws-fail connection 1002))
                 (0 nil)
                 (otherwise
                  (let ((code (+ (ash (aref payload 0) 8) (aref payload 1))))
                    (unless (or (<= 3000 code 4999)
                                (and (<= 1000 code 1014) (not (member code '(1004 1005 1006)))))
                      (ws-fail connection 1002)))
                  (ws-text connection payload 2)))
               (send-frame 8 payload (length payload) connection)
               (return))
            (9 (send-frame 10 payload (length payload) connection))
            (10 nil)))))))

(defun upgrade (server connection headers)
  (let ((stream (connection-stream connection))
        (key (header "Sec-WebSocket-Key" headers)))
    (unless (and key (= (length key) 24)
                 (string= (header "Sec-WebSocket-Version" headers) "13")
                 (header-token-p "upgrade" (header "Connection" headers)))
      (http-error stream "HTTP/1.1 400 Bad Request")
      (return-from upgrade))
    (let ((token (bend.handshake:accept-token
                  (map 'list #'char-code
                       (concatenate 'string key "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")))))
      (http-lines stream "HTTP/1.1 101 Switching Protocols" "Upgrade: websocket"
                  "Connection: Upgrade" (concatenate 'string "Sec-WebSocket-Accept: " token) ""))
    (when (sb-thread:with-mutex (*state-lock*)
            (unless (server-stopping server)
              (when (server-active server) (retire server (server-active server)))
              (setf (server-active server) connection)))
      (read-websocket connection))))

(defun handle-http (server connection)
  (let* ((stream (connection-stream connection))
         (line (read-http-line stream))
         (first (and line (position #\Space line)))
         (last (and first (position #\Space line :start (1+ first)))))
    (unless (and (eql first 3) last (string= line "GET" :end1 3))
      (return-from handle-http (http-error stream "HTTP/1.1 404 Not Found")))
    (let* ((path (subseq line (1+ first) (position #\? line :start (1+ first) :end last)))
           (path (subseq path 0 (min (length path) (- last first 1)))))
      (multiple-value-bind (headers valid) (read-headers stream)
        (cond ((not valid) (http-error stream "HTTP/1.1 400 Bad Request"))
              ((or (zerop (length path)) (char/= (char path 0) #\/))
               (http-error stream "HTTP/1.1 404 Not Found"))
              ((and (string= path "/ws")
                    (header-token-p "websocket" (header "Upgrade" headers)))
               (upgrade server connection headers))
              (t (serve-file stream (server-root server) path)))))))

(defun read-connection (server connection)
  (unwind-protect
       (handler-case (handle-http server connection)
         (stream-error () nil)
         (file-error () nil))
    (sb-thread:with-mutex (*state-lock*) (retire server connection))
    (sb-thread:with-mutex (*write-lock*)
      (ignore-errors (sb-bsd-sockets:socket-close (connection-socket connection))))
    (sb-thread:with-mutex (*state-lock*)
      (setf (server-readers server) (delete connection (server-readers server))))))

(defun accept-connections (server)
  (let* ((listener (server-listener server))
         (fd (sb-bsd-sockets:socket-file-descriptor listener)))
    (loop until (sb-thread:with-mutex (*state-lock*) (server-stopping server))
          when (sb-sys:wait-until-fd-usable fd :input 0.1)
            do (let ((socket (sb-bsd-sockets:socket-accept listener)))
                 (when socket
                   (sb-thread:with-mutex (*state-lock*)
                     (cond ((server-stopping server) (sb-bsd-sockets:socket-close socket))
                           (t
                            (setf (sb-bsd-sockets:non-blocking-mode socket) nil)
                            (let* ((stream (sb-bsd-sockets:socket-make-stream
                                            socket :input t :output t :buffering :full
                                            :element-type '(unsigned-byte 8)))
                                   (connection (make-connection :socket socket :stream stream)))
                              (push connection (server-readers server))
                              (setf (connection-thread connection)
                                    (sb-thread:make-thread
                                     (lambda () (read-connection server connection))
                                     :name "galaxy reader")))))))))))

(defun start-server (&key (port (parse-integer (or (sb-posix:getenv "GALAXY_PORT") "8765")))
                          (root *demo-root*))
  "Listen on loopback; ROOT contains web/ and node_modules/. Return the bound port."
  (sb-thread:with-mutex (*state-lock*)
    (when *server* (error "Galaxy server already running"))
    (let* ((listener (make-instance 'sb-bsd-sockets:inet-socket :type :stream :protocol :tcp))
           (server (make-server :listener listener :root (truename root))))
      (unwind-protect
           (progn
             (setf (sb-bsd-sockets:sockopt-reuse-address listener) t)
             (sb-bsd-sockets:socket-bind listener #(127 0 0 1) port)
             (sb-bsd-sockets:socket-listen listener 16)
             (setf (sb-bsd-sockets:non-blocking-mode listener) t)
             (let ((bound-port (nth-value 1 (sb-bsd-sockets:socket-name listener))))
               (setf (server-accept-thread server)
                     (sb-thread:make-thread (lambda () (accept-connections server))
                                            :name "galaxy accept")
                     *server* server)
               bound-port))
        (unless (eq *server* server) (sb-bsd-sockets:socket-close listener))))))

(defun stop-server ()
  (multiple-value-bind (server readers)
      (sb-thread:with-mutex (*state-lock*)
        (when *server*
          (let ((server *server*))
            (setf *server* nil (server-stopping server) t)
            (dolist (connection (server-readers server)) (retire server connection))
            (values server (copy-list (server-readers server))))))
    (when server
      (sb-thread:join-thread (server-accept-thread server))
      (sb-bsd-sockets:socket-close (server-listener server))
      (dolist (connection readers)
        (unless (eq (connection-thread connection) sb-thread:*current-thread*)
          (sb-thread:join-thread (connection-thread connection))))))
  nil)
