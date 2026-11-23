;; sbcl --load test-server.lisp   (test-server.sh emits out/handshake.lisp first)
(require :sb-bsd-sockets)
(require :sb-posix)
(setf *compile-verbose* nil *compile-print* nil)
(declaim (sb-ext:muffle-conditions sb-ext:compiler-note))
(load (compile-file "out/handshake.lisp"))
(load (compile-file "server.lisp" :output-file (merge-pathnames "out/server.fasl")))

(defpackage :galaxy-test (:use :cl))
(in-package :galaxy-test)

(defvar *failures* 0)
(defun check (name ok &optional detail)
  (format t "~:[FAIL~;ok  ~] ~a~@[ (~a)~]~%" ok name detail)
  (unless ok (incf *failures*)))

(defun read-raw (fd buffer k)
  "Read exactly K bytes from FD into BUFFER without going through a stream."
  (declare (type (simple-array (unsigned-byte 8) (*)) buffer) (type fixnum k fd))
  (let ((got 0))
    (declare (type fixnum got))
    (sb-sys:with-pinned-objects (buffer)
      (loop while (< got k)
            do (let ((n (sb-alien:alien-funcall
                         (sb-alien:extern-alien "read" (function sb-alien:long sb-alien:int
                                                                 sb-sys:system-area-pointer
                                                                 sb-alien:unsigned-long))
                         fd (sb-sys:sap+ (sb-sys:vector-sap buffer) got) (- k got))))
                 (if (plusp n) (incf got n) (return)))))
    got))

(defun connect (port)
  (let ((s (make-instance 'sb-bsd-sockets:inet-socket :type :stream :protocol :tcp)))
    (sb-bsd-sockets:socket-connect s #(127 0 0 1) port)
    (values (sb-bsd-sockets:socket-make-stream s :input t :output t :buffering :full
                                                 :element-type '(unsigned-byte 8))
            s)))

(defun send-text (stream &rest lines)
  (dolist (l lines)
    (write-sequence (sb-ext:string-to-octets l :external-format :ascii) stream)
    (write-byte 13 stream) (write-byte 10 stream))
  (finish-output stream))

(defun read-line-crlf (stream)
  (with-output-to-string (o)
    (loop for b = (read-byte stream nil)
          until (or (null b) (= b 10))
          unless (= b 13) do (write-char (code-char b) o))))

(defun read-head (stream)
  (loop for l = (read-line-crlf stream) until (zerop (length l)) collect l))

(defun http-get (port path)
  (multiple-value-bind (stream socket) (connect port)
    (send-text stream (format nil "GET ~a HTTP/1.1" path) "Host: x" "")
    (let* ((head (read-head stream))
           (len (loop for h in head
                      when (eql 0 (search "Content-Length: " h))
                        return (parse-integer h :start 16))))
      (sb-bsd-sockets:socket-close socket)
      (values (first head) len))))

(let* ((port (galaxy-server:start-server :port 0))
       (got (list nil))
       (lock (sb-thread:make-mutex)))
  (format t "server on port ~d~%" port)
  (check "GET / is 200" (search " 200 " (http-get port "/")))
  (multiple-value-bind (status len) (http-get port "/three/build/three.module.js")
    (check "GET three.module.js is 200" (search " 200 " status) len))
  (check "GET /../server.lisp is 404" (search " 404 " (http-get port "/../server.lisp")))
  (check "GET /three/package.json is 200" (search " 200 " (http-get port "/three/package.json")))
  (setf galaxy-server:*on-message*
        (lambda (text) (sb-thread:with-mutex (lock) (push text (car got)))))
  (multiple-value-bind (ws socket) (connect port)
    (send-text ws "GET /ws HTTP/1.1" "Host: x" "Upgrade: websocket" "Connection: Upgrade"
               "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" "Sec-WebSocket-Version: 13" "")
    (let ((head (read-head ws)))
      (check "upgrade is 101" (search " 101 " (first head)))
      (check "accept key matches RFC 6455 sample"
             (member "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" head :test #'string=)))
    ;; A masked text frame from the client.
    (let* ((msg (sb-ext:string-to-octets "{\"pointer\":[1,2]}" :external-format :utf-8))
           (mask #(17 34 51 68)))
      (write-byte #x81 ws) (write-byte (logior #x80 (length msg)) ws)
      (map nil (lambda (b) (write-byte b ws)) mask)
      (dotimes (i (length msg)) (write-byte (logxor (aref msg i) (aref mask (logand i 3))) ws))
      (finish-output ws))
    (loop repeat 50 until (sb-thread:with-mutex (lock) (car got)) do (sleep 0.02))
    (check "text message reaches *on-message*"
           (equal (car got) '("{\"pointer\":[1,2]}")) (car got))
    (check "client-connected-p" (galaxy-server:client-connected-p))
    ;; Binary frames out: the reader thread reads them into one buffer.
    (dolist (particles '(10000 200000))
      (let* ((n (* 12 particles))
             (frames 600)
             (payload (make-array n :element-type '(unsigned-byte 8) :initial-element 7))
             (buffer (make-array n :element-type '(unsigned-byte 8)))
             (seen 0)
             (fd (sb-bsd-sockets:socket-file-descriptor socket))
             (head (make-array 10 :element-type '(unsigned-byte 8)))
             (reader (sb-thread:make-thread
                      (lambda ()
                        ;; Every frame is FRAMES+10 of N bytes with a 10-byte or 4-byte header.
                        (let ((hlen (if (> n #xffff) 10 4)))
                          (loop repeat (+ frames 10)
                                do (read-raw fd head hlen)
                                   (when (= n (read-raw fd buffer n)) (incf seen))))))))
        (dotimes (i 10) (galaxy-server:ws-send-binary payload n)) ; warm up
        (sleep 0.2)
        (let ((b0 (sb-ext:get-bytes-consed)) (t0 (get-internal-real-time)))
          (dotimes (i frames) (galaxy-server:ws-send-binary payload n))
          ;; Read the counter before joining: thread exit allocates.
          (let ((bytes (- (sb-ext:get-bytes-consed) b0))
                (ms (/ (- (get-internal-real-time) t0) (/ internal-time-units-per-second 1000.0))))
            (sb-thread:join-thread reader)
            (check (format nil "~d frames of ~d B delivered" frames n) (= seen (+ frames 10)))
            (check (format nil "~d particles: bytes consed per frame" particles)
                   (zerop bytes)
                   (format nil "~,1f B/frame, ~,3f ms/frame" (/ bytes frames) (/ ms frames)))))))
    (sb-bsd-sockets:socket-close socket))
  (galaxy-server:stop-server)
  (check "stopped" (not (galaxy-server:client-connected-p)))
  (format t "~:[ALL PASS~;~:*~d FAILED~]~%" (and (plusp *failures*) *failures*))
  (sb-ext:exit :code (if (zerop *failures*) 0 1)))
