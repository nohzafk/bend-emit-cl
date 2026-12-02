import Base
import ./LAWS.bend as Laws
import ./galaxy.bend as G
import ./bool_facts.bend as B

# Proofs of the laws in LAWS.bend. F32 arithmetic and comparison do not
# compute in the checker, so no proof here uses a numeric fact. Each guard in
# the core is a Bool.pick(F32, c, new, old), and each proof splits on c: when
# c is True, c is the predicate on new itself (the core's inside and slow are
# the laws' in_box and speed_ok, by computation); when c is False, the result
# is old, which the premise covers.

# ---------------------------------------------------------------------------
# The two guard lemmas, for any predicate P on F32.

# A guard that adopts new only when P(new) says so keeps P, given P(old).
def pick_new(~P: F32 -> Bool, c: Bool, +n: F32, +a: F32, e: {c == P(n) : Bool}, ha: {P(a) == True{} : Bool}) -> {P(Bool.pick(F32, c, n, a)) == True{} : Bool}:
  match c:
    case False{}:
      ha
    case True{}:
      Equal.sym(Bool, True{}, P(n), e)

# A choice between two values that both satisfy P satisfies P.
def pick_both(~P: F32 -> Bool, c: Bool, +n: F32, +a: F32, hn: {P(n) == True{} : Bool}, ha: {P(a) == True{} : Bool}) -> {P(Bool.pick(F32, c, n, a)) == True{} : Bool}:
  match c:
    case False{}:
      ha
    case True{}:
      hn

# ---------------------------------------------------------------------------
# One axis.

def pos_ok(+a: F32, +u: F32, +dt: F32, ha: {Laws.in_box(a) == True{} : Bool}) -> {Laws.in_box(G.axis_pos(a, u, dt)) == True{} : Bool}:
  pick_new(~(x => Laws.in_box(x)), G.inside(F32.add(a, F32.mul(u, dt))), F32.add(a, F32.mul(u, dt)), a, {==}, ha)

def accel_ok(+v: F32, +f: F32, +dt: F32, hv: {Laws.speed_ok(v) == True{} : Bool}) -> {Laws.speed_ok(G.accel(v, f, dt)) == True{} : Bool}:
  pick_new(~(x => Laws.speed_ok(x)), G.slow(F32.add(v, F32.mul(f, dt))), F32.add(v, F32.mul(f, dt)), v, {==}, hv)

def bounce_ok(+u: F32, +v: F32, hv: {Laws.speed_ok(v) == True{} : Bool}) -> {Laws.speed_ok(G.bounce(u, v)) == True{} : Bool}:
  pick_new(~(x => Laws.speed_ok(x)), G.slow(F32.neg(u)), F32.neg(u), v, {==}, hv)

def vel_ok(+a: F32, +u: F32, +v: F32, +dt: F32, hu: {Laws.speed_ok(u) == True{} : Bool}, hv: {Laws.speed_ok(v) == True{} : Bool}) -> {Laws.speed_ok(G.axis_vel(a, u, v, dt)) == True{} : Bool}:
  pick_both(~(x => Laws.speed_ok(x)), G.inside(F32.add(a, F32.mul(u, dt))), u, G.bounce(u, v), hu, bounce_ok(u, v, hv))

# ---------------------------------------------------------------------------
# stays_in_box

def box_step(+x: F32, +y: F32, +z: F32, +vx: F32, +vy: F32, +vz: F32, +fx: F32, +fy: F32, +fz: F32, +dt: F32, +h: {Bool.and(Bool.and(Laws.in_box(x), Laws.in_box(y)), Laws.in_box(z)) == True{} : Bool}) -> {Laws.in_box_p(G.step(G.Particle{x, y, z, vx, vy, vz}, G.Push{fx, fy, fz, dt})) == True{} : Bool}:
  +hxy = B.and_l(Bool.and(Laws.in_box(x), Laws.in_box(y)), Laws.in_box(z), h)
  B.and_i(Bool.and(Laws.in_box(G.axis_pos(x, G.accel(vx, fx, dt), dt)), Laws.in_box(G.axis_pos(y, G.accel(vy, fy, dt), dt))), Laws.in_box(G.axis_pos(z, G.accel(vz, fz, dt), dt)),
    B.and_i(Laws.in_box(G.axis_pos(x, G.accel(vx, fx, dt), dt)), Laws.in_box(G.axis_pos(y, G.accel(vy, fy, dt), dt)),
      pos_ok(x, G.accel(vx, fx, dt), dt, B.and_l(Laws.in_box(x), Laws.in_box(y), hxy)),
      pos_ok(y, G.accel(vy, fy, dt), dt, B.and_r(Laws.in_box(x), Laws.in_box(y), hxy))),
    pos_ok(z, G.accel(vz, fz, dt), dt, B.and_r(Bool.and(Laws.in_box(x), Laws.in_box(y)), Laws.in_box(z), h)))

def Laws.stays_in_box(p, f, h):
  match p f:
    case G.Particle{x, y, z, vx, vy, vz} G.Push{fx, fy, fz, dt}:
      box_step(x, y, z, vx, vy, vz, fx, fy, fz, dt, h)

# ---------------------------------------------------------------------------
# speed_kept

def speed_step(+x: F32, +y: F32, +z: F32, +vx: F32, +vy: F32, +vz: F32, +fx: F32, +fy: F32, +fz: F32, +dt: F32, +h: {Bool.and(Bool.and(Laws.speed_ok(vx), Laws.speed_ok(vy)), Laws.speed_ok(vz)) == True{} : Bool}) -> {Laws.speed_ok_p(G.step(G.Particle{x, y, z, vx, vy, vz}, G.Push{fx, fy, fz, dt})) == True{} : Bool}:
  +hxy = B.and_l(Bool.and(Laws.speed_ok(vx), Laws.speed_ok(vy)), Laws.speed_ok(vz), h)
  +hx = B.and_l(Laws.speed_ok(vx), Laws.speed_ok(vy), hxy)
  +hy = B.and_r(Laws.speed_ok(vx), Laws.speed_ok(vy), hxy)
  +hz = B.and_r(Bool.and(Laws.speed_ok(vx), Laws.speed_ok(vy)), Laws.speed_ok(vz), h)
  B.and_i(Bool.and(Laws.speed_ok(G.axis_vel(x, G.accel(vx, fx, dt), vx, dt)), Laws.speed_ok(G.axis_vel(y, G.accel(vy, fy, dt), vy, dt))), Laws.speed_ok(G.axis_vel(z, G.accel(vz, fz, dt), vz, dt)),
    B.and_i(Laws.speed_ok(G.axis_vel(x, G.accel(vx, fx, dt), vx, dt)), Laws.speed_ok(G.axis_vel(y, G.accel(vy, fy, dt), vy, dt)),
      vel_ok(x, G.accel(vx, fx, dt), vx, dt, accel_ok(vx, fx, dt, hx), hx),
      vel_ok(y, G.accel(vy, fy, dt), vy, dt, accel_ok(vy, fy, dt, hy), hy)),
    vel_ok(z, G.accel(vz, fz, dt), vz, dt, accel_ok(vz, fz, dt, hz), hz))

def Laws.speed_kept(p, f, h):
  match p f:
    case G.Particle{x, y, z, vx, vy, vz} G.Push{fx, fy, fz, dt}:
      speed_step(x, y, z, vx, vy, vz, fx, fy, fz, dt, h)

# ---------------------------------------------------------------------------
# run: run_none and run_one by computation, run_split and run_stays_in_box by
# induction on the first list, which is the list run recurses on.

def Laws.run_none(p):
  {==}

def Laws.run_one(f, p):
  {==}

def Laws.run_split(a, b, p):
  match a:
    case []:
      {==}
    case f <> rest:
      Laws.run_split(rest, b, G.step(p, f))

def Laws.run_stays_in_box(fs, p, h):
  match fs:
    case []:
      h
    case +f <> rest:
      Laws.run_stays_in_box(rest, G.step(p, f), Laws.stays_in_box(p, f, h))

def main() -> U32:
  0
