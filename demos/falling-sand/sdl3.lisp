;; The few SDL3 calls the demo needs, through sb-alien. Every call here takes
;; pointers or scalars, so no struct is passed by value.
(defpackage :sdl3
  (:use :cl)
  (:export #:init #:quit #:create-window #:create-renderer #:create-texture
           #:set-texture-scale-mode #:update-texture #:render-clear #:render-texture
           #:render-present #:set-render-vsync #:set-render-draw-color
           #:set-render-draw-blend-mode #:render-fill-rect #:set-render-scale
           #:render-debug-text #:render-read-pixels #:set-render-logical-presentation
           #:render-coordinates-from-window #:+window-resizable+ #:+logical-letterbox+ #:destroy-surface #:poll-event #:get-mouse-state #:get-error
           #:+init-video+ #:+argb8888+ #:+streaming+ #:+event-quit+ #:+event-key-down+
           #:+blend+ #:with-frect #:event-type #:event-key #:+button-left+ #:+button-right+))
(in-package :sdl3)

(sb-alien:load-shared-object "/opt/homebrew/lib/libSDL3.dylib")

(defconstant +init-video+ #x20)
(defconstant +argb8888+ #x16362004)
(defconstant +streaming+ 1)
(defconstant +event-quit+ #x100)
(defconstant +event-key-down+ #x300)
(defconstant +blend+ 1)
(defconstant +button-left+ 1)
(defconstant +button-right+ 4)
(defconstant +window-resizable+ #x20)
(defconstant +logical-letterbox+ 2)

(defmacro defsdl (lisp-name c-name result &rest args)
  `(sb-alien:define-alien-routine (,c-name ,lisp-name) ,result ,@args))

(defsdl init "SDL_Init" (sb-alien:boolean 8) (flags sb-alien:unsigned-int))
(defsdl quit "SDL_Quit" sb-alien:void)
(defsdl get-error "SDL_GetError" sb-alien:c-string)
(defsdl create-window "SDL_CreateWindow" sb-sys:system-area-pointer
  (title sb-alien:c-string) (w sb-alien:int) (h sb-alien:int) (flags sb-alien:unsigned-long-long))
(defsdl create-renderer "SDL_CreateRenderer" sb-sys:system-area-pointer
  (window sb-sys:system-area-pointer) (name sb-alien:c-string))
(defsdl create-texture "SDL_CreateTexture" sb-sys:system-area-pointer
  (r sb-sys:system-area-pointer) (format sb-alien:unsigned-int) (access sb-alien:int)
  (w sb-alien:int) (h sb-alien:int))
(defsdl set-texture-scale-mode "SDL_SetTextureScaleMode" (sb-alien:boolean 8)
  (tex sb-sys:system-area-pointer) (mode sb-alien:int))
(defsdl update-texture "SDL_UpdateTexture" (sb-alien:boolean 8)
  (tex sb-sys:system-area-pointer) (rect sb-sys:system-area-pointer)
  (pixels sb-sys:system-area-pointer) (pitch sb-alien:int))
(defsdl render-clear "SDL_RenderClear" (sb-alien:boolean 8) (r sb-sys:system-area-pointer))
(defsdl render-texture "SDL_RenderTexture" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (tex sb-sys:system-area-pointer)
  (src sb-sys:system-area-pointer) (dst sb-sys:system-area-pointer))
(defsdl render-present "SDL_RenderPresent" (sb-alien:boolean 8) (r sb-sys:system-area-pointer))
(defsdl set-render-vsync "SDL_SetRenderVSync" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (vsync sb-alien:int))
(defsdl set-render-draw-color "SDL_SetRenderDrawColor" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (red sb-alien:unsigned-char) (green sb-alien:unsigned-char)
  (blue sb-alien:unsigned-char) (alpha sb-alien:unsigned-char))
(defsdl set-render-draw-blend-mode "SDL_SetRenderDrawBlendMode" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (mode sb-alien:unsigned-int))
(defsdl render-fill-rect "SDL_RenderFillRect" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (rect sb-sys:system-area-pointer))
(defsdl set-render-scale "SDL_SetRenderScale" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (sx sb-alien:single-float) (sy sb-alien:single-float))
(defsdl render-debug-text "SDL_RenderDebugText" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (x sb-alien:single-float) (y sb-alien:single-float)
  (str sb-sys:system-area-pointer))     ; a NUL-terminated byte buffer, so no string is converted per call
(defsdl poll-event "SDL_PollEvent" (sb-alien:boolean 8) (event sb-sys:system-area-pointer))
(defsdl render-read-pixels "SDL_RenderReadPixels" sb-sys:system-area-pointer
  (r sb-sys:system-area-pointer) (rect sb-sys:system-area-pointer))
(defsdl destroy-surface "SDL_DestroySurface" sb-alien:void (s sb-sys:system-area-pointer))
(defsdl set-render-logical-presentation "SDL_SetRenderLogicalPresentation" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (w sb-alien:int) (h sb-alien:int) (mode sb-alien:int))
(defsdl render-coordinates-from-window "SDL_RenderCoordinatesFromWindow" (sb-alien:boolean 8)
  (r sb-sys:system-area-pointer) (wx sb-alien:single-float) (wy sb-alien:single-float)
  (x sb-sys:system-area-pointer) (y sb-sys:system-area-pointer))
(defsdl get-mouse-state "SDL_GetMouseState" sb-alien:unsigned-int
  (x sb-sys:system-area-pointer) (y sb-sys:system-area-pointer))

;; SDL_Event is a 128-byte union: the type is the u32 at 0, and a key event's
;; keycode is the u32 at 28.
(defun event-type (ev) (sb-sys:sap-ref-32 ev 0))
(defun event-key (ev) (sb-sys:sap-ref-32 ev 28))

(defmacro with-frect ((var x y w h) &body body)
  "Bind VAR to a pointer to an SDL_FRect {x, y, w, h} for the extent of BODY."
  `(sb-alien:with-alien ((,var (array single-float 4)))
     (let ((,var (sb-alien:alien-sap ,var)))
       (setf (sb-sys:sap-ref-single ,var 0) (float ,x 1f0)
             (sb-sys:sap-ref-single ,var 4) (float ,y 1f0)
             (sb-sys:sap-ref-single ,var 8) (float ,w 1f0)
             (sb-sys:sap-ref-single ,var 12) (float ,h 1f0))
       ,@body)))
