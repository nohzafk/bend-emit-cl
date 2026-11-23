import Base
import ./galaxy.bend as G

# Laws of the particle core. The host steps every particle once per frame
# with forces from unproved Lisp force fields; these laws hold for every
# force and every time step, NaN and infinities included.
#
# F32 arithmetic and comparison are opaque to the checker, so "in the box"
# below means "the hardware comparisons say so", not a numeric bound the
# checker computed.

# The box, stated here apart from the core: on every axis, the comparisons
# with -1 and 1 say the coordinate lies between them.
def in_box(+a: F32) -> Bool:
  F32.is_ge(a, F32.neg(1.0)) && F32.is_le(a, 1.0)

def in_box_p(+p: G.Particle) -> Bool:
  match p:
    case G.Particle{x, y, z, vx, vy, vz}:
      in_box(x) && in_box(y) && in_box(z)

# The speed limit, stated here apart from the core: on every axis, the
# comparisons with -4 and 4 say the velocity lies between them.
def speed_ok(+v: F32) -> Bool:
  F32.is_ge(v, F32.neg(4.0)) && F32.is_le(v, 4.0)

def speed_ok_p(+p: G.Particle) -> Bool:
  match p:
    case G.Particle{x, y, z, vx, vy, vz}:
      speed_ok(vx) && speed_ok(vy) && speed_ok(vz)

# Guarantees: a particle inside the box is inside the box after one frame,
#   whatever the force and the time step.
# Why it matters: a force field typed live at the REPL (a 1/r pull with r = 0,
#   a huge gain) would otherwise fling particles out of the scene or turn
#   their coordinates into NaN, and they would vanish from the picture.
law stays_in_box:
  for +p: G.Particle
  for +f: G.Push
  for h: {in_box_p(p) == True{} : Bool}
  {in_box_p(G.step(p, f)) == True{} : Bool}

# Guarantees: a particle whose velocity is within the limit on every axis is
#   still within it after one frame, whatever the force and the time step.
# Why it matters: without a limit, one frame of a huge force makes a particle
#   streak across the box; with it, a particle moves at most 4 units per
#   second on each axis however wild the force field is.
law speed_kept:
  for +p: G.Particle
  for +f: G.Push
  for h: {speed_ok_p(p) == True{} : Bool}
  {speed_ok_p(G.step(p, f)) == True{} : Bool}

# Guarantees: replaying no frames leaves the particle as it was.
# Why it matters: jumping the timeline to a keyframe and replaying nothing
#   must show the keyframe itself.
law run_none:
  for +p: G.Particle
  {G.run([], p) == p : G.Particle}

# Guarantees: replaying one frame is one live step with that frame's push.
# Why it matters: replay and the live simulation call the same step; a replay
#   that drifted from it would show a different galaxy.
law run_one:
  for +f: G.Push
  for +p: G.Particle
  {G.run([f], p) == G.step(p, f) : G.Particle}

# Guarantees: replaying frames a and then frames b from where a ended gives
#   the same particle as replaying a followed by b in one go.
# Why it matters: the timeline replays from the nearest keyframe instead of
#   from frame 0; this is what makes that the same as the live run. It holds
#   for any pure step; it says nothing about whether the host logged the
#   right pushes.
law run_split:
  for +a: List<&2, G.Push>
  for +b: List<&2, G.Push>
  for +p: G.Particle
  {G.run(List.append(&2, G.Push, a, b), p) == G.run(b, G.run(a, p)) : G.Particle}

# Guarantees: a particle inside the box stays inside it over any number of
#   frames.
# Why it matters: the HUD claims that no particle ever leaves the box; this
#   is that claim for a whole replayed timeline, not for one frame.
law run_stays_in_box:
  for +fs: List<&2, G.Push>
  for +p: G.Particle
  for h: {in_box_p(p) == True{} : Bool}
  {in_box_p(G.run(fs, p)) == True{} : Bool}

def main() -> U32:
  0
