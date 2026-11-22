;;; The libraries the benchmarks measure emitted code against. qlot reads this
;;; to know what to install under .qlot; nothing loads it.
(defsystem "bench-refs"
  :depends-on ("ironclad" "cl-ppcre"))
