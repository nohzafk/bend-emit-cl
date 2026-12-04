import Base
import ./tables.bend as T

# A module that calls the trees of tables.bend, for an image where that module has no entries of its own.

def kind(+c: U32) -> String:
  T.cat(c)

def folds(+c: U32) -> List<U32>:
  T.fo(c)

def maybe(+c: U32) -> Maybe<U32>:
  T.mb(c)

def both(+b: U32, +a: U32) -> U32:
  T.cm(b, a)

def kept(+c: U32) -> U32:
  T.nr(c)
