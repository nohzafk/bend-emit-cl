import Base

# F32 as bend computes it: as IEEE 754 does with its traps off. With a NaN on
# either side, quiet or signalling, is_ne is True and is_eq, is_lt, is_le,
# is_gt, is_ge are False; 0/0, inf-inf, sqrt(-1) are NaN, 1/0 and an
# overflow inf.

# The six comparisons of a and b, in the order eq, ne, lt, le, gt, ge.
def cmps(+a: F32, +b: F32) -> List<&2, Bool>:
  [F32.is_eq(a, b), F32.is_ne(a, b), F32.is_lt(a, b), F32.is_le(a, b), F32.is_gt(a, b), F32.is_ge(a, b)]

# The F32 with the bits u: 2143289344 is a quiet NaN, 2139095041 a signalling one.
def from_bits(u: U32) -> F32:
  match u:
    case U32{w}:
      F32{w}

def cmps_some(m: Maybe<&2, F32>, +b: F32) -> List<&2, Bool>:
  match m:
    case Some{a}:
      cmps(a, b)
    case None{}:
      []

# A NaN made by bend itself, from text.
def cmps_read(s: String, +b: F32) -> List<&2, Bool>:
  cmps_some(F32.read(s), b)

# 0 for a NaN, as for any value below 1.
def to_u32(a: F32) -> U32:
  F32.to_u32(a)

def count_below.step(b: Bool, n: U32) -> U32:
  match b:
    case True{}:
      (n + 1 : U32)
    case False{}:
      n

# How many of xs are below t: a comparison in a loop.
def count_below.go(xs: List<&2, F32>, +t: F32, n: U32) -> U32:
  match xs:
    case []:
      n
    case x <> rest:
      count_below.go(rest, t, count_below.step(F32.is_lt(x, t), n))

def count_below(xs: List<&2, F32>, +t: F32) -> U32:
  count_below.go(xs, t, 0)

# The bits of each one-operand F32 operation of a, in the order
# neg abs sqrt exp log log2 log10 sin cos tan asin acos atan sinh cosh tanh floor ceil trunc.
def un_ops(+a: F32) -> List<&2, U32>:
  [F32.bits(F32.neg(a)),
   F32.bits(F32.abs(a)),
   F32.bits(F32.sqrt(a)),
   F32.bits(F32.exp(a)),
   F32.bits(F32.log(a)),
   F32.bits(F32.log2(a)),
   F32.bits(F32.log10(a)),
   F32.bits(F32.sin(a)),
   F32.bits(F32.cos(a)),
   F32.bits(F32.tan(a)),
   F32.bits(F32.asin(a)),
   F32.bits(F32.acos(a)),
   F32.bits(F32.atan(a)),
   F32.bits(F32.sinh(a)),
   F32.bits(F32.cosh(a)),
   F32.bits(F32.tanh(a)),
   F32.bits(F32.floor(a)),
   F32.bits(F32.ceil(a)),
   F32.bits(F32.trunc(a))]

# The bits of each two-operand F32 operation of a and b, in the order
# add sub mul div mod pow atan2.
def bin_ops(+a: F32, +b: F32) -> List<&2, U32>:
  [F32.bits(F32.add(a, b)),
   F32.bits(F32.sub(a, b)),
   F32.bits(F32.mul(a, b)),
   F32.bits(F32.div(a, b)),
   F32.bits(F32.mod(a, b)),
   F32.bits(F32.pow(a, b)),
   F32.bits(F32.atan2(a, b))]

# u, or the quiet NaN 2143289344 when u is the bits of a NaN
def canon.pick(nan: Bool, u: U32) -> U32:
  match nan:
    case True{}:
      2143289344
    case False{}:
      u

# whether m, the bits of an F32 without its sign, are a NaN's: in U32 alone, so
# bend run answers canon
def canon.nan(m: U32) -> Bool:
  (m > 2139095040 : U32)

def canon(+u: U32) -> U32:
  canon.pick(canon.nan((u % 2147483648 : U32)), u)

def canon_all(us: List<&2, U32>) -> List<&2, U32>:
  match us:
    case []:
      []
    case u <> rest:
      canon(u) <> canon_all(rest)

# un_ops and bin_ops with every NaN as one: IEEE 754 leaves the sign and payload
# of a NaN result open, and bend's native build takes them from the platform's
# libm (on arm64 macOS, asin(-4) is the NaN 4290772992, the Lisp's 2143289344).
# conformance: skip un_ops bin_ops -- a NaN's sign comes from libm, compared as un_ops.canon and bin_ops.canon
def un_ops.canon(+a: F32) -> List<&2, U32>:
  canon_all(un_ops(a))

def bin_ops.canon(+a: F32, +b: F32) -> List<&2, U32>:
  canon_all(bin_ops(a, b))

def show(a: F32) -> String:
  F32.show(a)

# No parameters, so called once: -0 and literals that round when stored.
def specials() -> List<&2, F32>:
  [F32.neg(0.0), 0.1, 1.0e-40, 3.4028235e38, 16777217.0]

# Literal divisions by zero: a NaN and two infinities, divided when the code
# runs, so the Lisp compiler neither folds them nor warns.
def div_zero() -> List<&2, F32>:
  [F32.div(0.0, 0.0), F32.div(1.0, 0.0), F32.div(F32.neg(1.0), 0.0)]

# A value divided by itself, where the Lisp compiler knows the value's bounds:
# 0/0 is a NaN, not 1.
def self_div(+x: F32) -> F32:
  F32.div(x, x)

def div_self(c: Bool) -> F32:
  self_div(Bool.pick(F32, c, 0.0, 0.5))

def ratio(a: F32, b: F32) -> F32:
  F32.div(a, b)

def div_inlined() -> F32:
  ratio(0.0, 0.0)

# No parameters and no F32: bend run answers it.
def answer() -> U32:
  (6 * 7 : U32)

# No F32 work: its public function runs with SBCL's float traps as they are.
def no_float(n: U32) -> U32:
  (n * 3 : U32)
