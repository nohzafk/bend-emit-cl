// ---- Loop Register Types Pass ----
// A self-tail loop sets its parameters with psetq and jumps back, and SBCL takes
// a proclaimed ftype as an assertion on the arguments at entry only: once a
// parameter is set, the loop reads it as of type t, and every use of it
// (arithmetic, an aref, a struct slot) goes through a generic call or a check.
// This pass declares, in each loop of one def, each parameter's type from the
// ftype above the defun, so the type holds in every round. A round assigns its
// parameter a value of the same Bend type, so the same Lisp type; a lazy
// parameter, which may hold a thunk, is t in the ftype and stays undeclared. A
// loop of several defs (a $pc dispatch) shares its registers among defs whose
// parameters differ, so it is left as it is.

