import Base

# The proved core of the particle galaxy: one particle, one frame.
#
# The host computes a force for every particle (the deffield force fields,
# which are unproved Lisp) and calls step once per particle per frame. The
# core accepts any force and any dt, NaN and infinities included.
#
# Bend's checker treats F32 arithmetic and comparison as opaque, so the core
# keeps its bounds by guards rather than by arithmetic: a new value is adopted
# only when the hardware comparison says it is inside its range, and otherwise
# the old value stays. NaN fails every comparison, so it is never adopted.

type Particle is Data:
  Particle{x: F32, y: F32, z: F32, vx: F32, vy: F32, vz: F32}

# One frame's input for one particle: the force on each axis and the time step.
type Push is Data:
  Push{fx: F32, fy: F32, fz: F32, dt: F32}

# The box is [-1, 1] on every axis.
def inside(+a: F32) -> Bool:
  Bool.and(F32.is_ge(a, F32.neg(1.0)), F32.is_le(a, 1.0))

# Every axis of the velocity stays in [-4, 4] units per second.
def slow(+v: F32) -> Bool:
  Bool.and(F32.is_ge(v, F32.neg(4.0)), F32.is_le(v, 4.0))

# The velocity after the push, or the old velocity when the new one is too fast.
def accel(+v: F32, +f: F32, +dt: F32) -> F32:
  +u = F32.add(v, F32.mul(f, dt))
  Bool.pick(F32, slow(u), u, v)

# The position after moving at u, or the old position when the move leaves the box.
def axis_pos(+a: F32, +u: F32, +dt: F32) -> F32:
  +n = F32.add(a, F32.mul(u, dt))
  Bool.pick(F32, inside(n), n, a)

# The reversed velocity, or the old velocity when the reversal is too fast.
def bounce(+u: F32, +v: F32) -> F32:
  +r = F32.neg(u)
  Bool.pick(F32, slow(r), r, v)

# The velocity after moving at u: u when the move stays in the box, else the
# bounce off the wall.
def axis_vel(+a: F32, +u: F32, +v: F32, +dt: F32) -> F32:
  +n = F32.add(a, F32.mul(u, dt))
  Bool.pick(F32, inside(n), u, bounce(u, v))

def step(+p: Particle, +f: Push) -> Particle:
  match p f:
    case Particle{x, y, z, vx, vy, vz} Push{fx, fy, fz, dt}:
      +ux = accel(vx, fx, dt)
      +uy = accel(vy, fy, dt)
      +uz = accel(vz, fz, dt)
      Particle{axis_pos(x, ux, dt), axis_pos(y, uy, dt), axis_pos(z, uz, dt),
               axis_vel(x, ux, vx, dt), axis_vel(y, uy, vy, dt), axis_vel(z, uz, vz, dt)}

# Many frames of one particle, oldest push first. The pushes come first
# because a recursive call must shrink its first argument that changes.
def run(+fs: List<&2, Push>, +p: Particle) -> Particle:
  match fs:
    case []:
      p
    case +f <> +rest:
      run(rest, step(p, f))

def psum(+q: Particle) -> F32:
  match q:
    case Particle{a, b, c, d, e, g}:
      F32.add(F32.add(a, b), F32.add(c, F32.add(d, F32.add(e, g))))

# The host's entry point. It takes the particle and the push apart so that
# bend-emit-cl emits an unboxed twin of step that returns six values; it only
# emits that twin when a Bend caller takes step's result apart.
def step_parts(+x: F32, +y: F32, +z: F32, +vx: F32, +vy: F32, +vz: F32,
               +fx: F32, +fy: F32, +fz: F32, +dt: F32) -> F32:
  psum(step(Particle{x, y, z, vx, vy, vz}, Push{fx, fy, fz, dt}))

def main() -> U32:
  0
