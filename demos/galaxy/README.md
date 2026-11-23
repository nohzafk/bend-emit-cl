# A particle galaxy with a proved core

Tens of thousands of glowing particles turn in a 3D box in the browser. The
physics of one particle for one frame is one Bend function, `step`. Bend
proves that it keeps the particle in the box and under a speed limit for any
force, NaN and infinities included. bend-emit-cl turns it into Common Lisp,
and SBCL steps every particle with unboxed single floats without allocating
any memory per frame. The same SBCL process serves the page and pushes each
frame over a WebSocket; three.js only draws. While the galaxy runs, you can
define force fields and shapes from Emacs over SLY, and an error in a field
freezes the galaxy on the live stack until you fix it.

## Run it

```sh
./run.sh                   # opens the page in the browser
GALAXY_N=200000 ./run.sh   # start with 200,000 particles (default 50,000)
```

`run.sh` installs three.js with bun on the first run, emits `galaxy.bend` and
`handshake.bend` into `out/`, runs the proof gate, then starts the server on
`http://127.0.0.1:8765/` (set `GALAXY_PORT` to change it). The HUD's third
line shows `PROVED` only when the gate passed. If an Emacs SLY is installed,
`run.sh` also starts slynk on port 4006 (set `GALAXY_SLYNK_PORT` to change
it), so it can run next to the falling-sand demo on 4005. To connect:
`M-x sly-connect RET localhost RET 4006`.

The demo needs SBCL 2.6.x, bun, and the Bend toolchain named in
`../../BEND_VERSION`, installed under `$BEND_TOOLCHAINS/bend-<version>/`.
No Lisp libraries: the HTTP and WebSocket server is in `server.lisp`.

| key | does |
|---|---|
| drag | orbit the camera |
| wheel | zoom |
| 1 / 2 / 3 | 10,000 / 50,000 / 200,000 particles |
| R | new galaxy |
| Space | pause |
| B | bloom on / off |
| Enter / Backspace | when parked and no SLY is connected: retry the frame / turn the field off |

## The galaxy

The box is [-1, 1] on every axis, drawn as the blue wire frame. Each frame,
Lisp computes the force on every particle from the force fields that are on,
and the core moves the particle:

- **Speed limit:** a new velocity is kept only when every axis is within
  [-4, 4]. Otherwise the old velocity stays.
- **Box:** a new position is kept only when the hardware comparisons say it
  is inside the box. Otherwise the particle stays where it was and that axis
  of its velocity reverses: it bounces.

At the start, the only field is `well`, a harmonic well that pulls every
particle toward the centre in proportion to its distance. In that well every
particle takes the same time to go round, so the three spiral arms of the
`spiral` shape turn together and do not wind up. Colour goes from blue to
orange with speed.

## What is proved

`LAWS.bend` holds six laws about the core, for every particle, every force and
every time step:

| law | says |
|---|---|
| `stays_in_box` | a particle in the box is in the box after one frame |
| `speed_kept` | a velocity within the limit on every axis is within it after one frame |
| `run_stays_in_box` | a particle in the box stays in it over any list of frames |
| `run_none` | running no frames leaves the particle as it was |
| `run_one` | running one frame is one call to `step` |
| `run_split` | running frames `a` then `b` from where `a` ended equals running `a ++ b` in one go |

Read these with three limits:

- **"In the box" means the comparisons say so.** Bend's checker treats F32
  arithmetic and comparison as opaque: it cannot even compute
  `0.0 <= 1.0`. So no law states a numeric bound. The laws say that the core
  keeps a new value only when the hardware comparison accepts it. NaN fails
  every comparison, so it is never kept.
- **The laws say nothing about motion.** A core in which no particle ever
  moves keeps every law. Whether the galaxy moves the way physics says is
  not claimed.
- **There is no timeline.** `run_*` say that replaying from a keyframe equals
  the live run, but the demo does not record or replay frames. Do not show
  them as a feature.

The force fields are unproved Lisp. The laws hold whatever they return.

```sh
./bend-check PROOF.bend --verdict   # ALL PROOFS CHECK, under 1 s of CPU
./falsify.sh                        # 200,000 random cases through the emitted Lisp, NaN and Inf mixed in
./falsify.sh path/to/mutant.bend    # the same, against a changed copy of the core
./test-server.sh                    # HTTP, the RFC 6455 handshake, and 0 B per frame at 10k and 200k particles
```

The proof follows the shape of the core. After a change to `galaxy.bend` the
gate can fail even when no law is broken; `falsify.sh` tells the two apart.

The WebSocket handshake needs SHA-1 and base64. Both come from BendHub
packages, emitted through bend-emit-cl (`handshake.bend`): SHA-1 from
`element-crypto`, base64 from `ezhttp`. Neither package proves anything about
SHA-1.

| file | role |
|---|---|
| `galaxy.bend` | the core |
| `LAWS.bend`, `PROOF.bend`, `bool_facts.bend` | the laws and their proof |
| `falsify.sh`, `falsify.lisp` | the random falsifier |
| `sim.lisp` | the frame loop, packing a frame |
| `server.lisp`, `handshake.bend` | HTTP, WebSocket |
| `dsl.lisp` | `deffield`, `defshape`, `fields`, `drop` |
| `park.lisp` | frame snapshots and the restarts |
| `web/index.html` | the three.js page |
| `examples.lisp` | the forms evaluated in acts 3 and 4 |

## Screencast script

These numbers were measured on an Apple Silicon Mac in Playwright's
Chromium. The page draws at the display's refresh rate; SBCL pushes 60
frames a second.

| particles | page FPS | step | allocated per frame | sent per frame |
|---|---|---|---|---|
| 50,000 | 120 | ~1 ms | 0 B | 781 KB |
| 200,000 | 120 | ~3.6 ms | 0 B | 3.1 MB |

Record at 50,000. At 200,000 with four fields on, a step takes 11–19 ms, over
the 16.7 ms a 60 FPS frame allows.

### Act 1: the proved core

1. Show `galaxy.bend`, then `LAWS.bend`.
2. Plant the bug: rewrite `inside` to reject what is outside instead of
   accepting what is inside. It reads the same, but NaN is neither below -1
   nor above 1, so it gets in.

   ```bend
   def inside(+a: F32) -> Bool:
     Bool.not(Bool.or(F32.is_lt(a, F32.neg(1.0)), F32.is_gt(a, 1.0)))
   ```

3. Run `./bend-check PROOF.bend --verdict`. The output is
   `SOME PROOFS FAIL`, at `pos_ok`.
4. Run `./falsify.sh`. It prints particles whose position has become NaN
   and ends with failures for `STAYS_IN_BOX` and `RUN_STAYS_IN_BOX`. This is
   the step that shows a law is broken; the gate alone would also fail on a
   harmless rewrite.
5. Undo the change. `./bend-check PROOF.bend --verdict` prints
   `ALL PROOFS CHECK`, and `./falsify.sh` ends with `failures: NIL`.

### Act 2: down to the metal

1. Run `./run.sh`. The page opens with three arms turning in the box.
2. Point at the HUD:
   - `consed 0 B/frame`;
   - the step time and the bytes sent per frame;
   - `box + speed guard laws: PROVED`.
3. Run `bun ../../src/cli.js galaxy.bend out --report`. It prints
   `twin $step$s0_1$mv takes p and f apart and returns the result as values`.
4. In the REPL, run `(disassemble 'bend.galaxy::$step$s0_1$mv)`: single-float
   registers, no allocation, no trace of the proof.
5. Press 3 for 200,000 particles. The HUD still shows `0 B/frame`.
   Press 2 to go back.

### Act 3: up into Lisp

Connect SLY, then in `examples.lisp` evaluate each form with `C-M-x`. A field
is on as soon as it is defined.

1. `vortex`: the arms swing outward. Where they reach the walls, the disc's
   corners are cut square: that is the box law at work.
2. `pulse`: the whole galaxy breathes once a second.
3. `twins`: two attractors circle the centre and tear the arms into two
   streams.
4. `(fields well)`, then `ring`: a tilted ring of particles on circular
   orbits.
5. `shell`: a sphere at rest collapses to a point and grows back.
6. `(use-shape 'spiral)` to go back to the start.

The HUD's third line names the fields that are on and the shape, for
example `field well + twins | shape spiral`. It stays at `0 B/frame`
throughout: all fields that are on are compiled into one function.

### Act 4: park and restart

1. Evaluate `ripple` at the end of `examples.lisp`. Inside `r = 0.5`,
   `(sqrt (- r 0.5))` is the square root of a negative number, which in
   Common Lisp is a complex number.
2. The galaxy freezes on the frame that hit the error. A red banner shows
   `PARKED ON LIVE STACK - frame #…`, `TYPE-ERROR in field ripple`, and how
   many particles are intact in the box. The camera still turns.
3. The SLY debugger opens with the restarts RETRY-FRAME, DROP-FIELD, PAUSE
   and ABORT. The backtrace shows `FIELD-RIPPLE`.
4. Change `(- r 0.5)` to `(max 0.0 (- r 0.5))`, evaluate it, and pick
   RETRY-FRAME. The galaxy continues from the same frame.
5. Optional: plant the bug again and pick DROP-FIELD. The galaxy continues
   and `ripple` leaves the HUD.

A division by zero does not park: float traps are masked, so `(/ 1.0 0.0)` is
infinity, and the guards keep the particle in the box. That is why act 4 uses
a complex number instead.
