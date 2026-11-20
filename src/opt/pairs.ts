// For the report: why a pass that reads a def's Lisp back did not read it.
export const readBackWhy = {
  several: (def: string): string =>
    `its Lisp text also holds ${[...def.matchAll(/^\(defun (\S+)/gm)].slice(1).map((m) => m[1]).join(", ")}, and the pass reads only a def emitted alone`,
  name: "its defun has a name or a parameter list the pass does not read",
  lambdaList: "its defun has a lambda-list keyword (&optional, &rest, ...)",
  body: "its body is more than one form",
};
