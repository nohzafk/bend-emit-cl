# Particle Galaxy — Proved Bounds, 0 B/Frame, Live Force Fields

50,000–200,000 glowing 3D particles turning inside a `[-1, 1]³` box in your browser, stepped by a single Bend 2 function, `step`.

- **Proved in Bend 2**: 6 laws guaranteeing every particle stays inside the box and under the speed limit for *any* external force — including `NaN` and `±∞`.
- **Native speed, zero garbage**: `bend-emit-cl` unboxes `step` into immediate SBCL `single-float` values (`$step$s0_1$mv`), stepping 50,000 particles in **~1 ms** (200,000 in **~3.6 ms**) at **0 bytes allocated per frame**.
- **One SBCL process, zero Lisp dependencies**: the same SBCL image runs the simulation and serves HTTP + WebSocket frames to Three.js (using SHA-1 and base64 bridged from BendHub packages via `bend-emit-cl`).
- **Live Lisp DSL & stack parking**: write new 3D force fields and shapes live from Emacs SLY; a bug in a field parks the galaxy on its live stack until you fix it and resume.

<p align="center">
  <img src="../../docs/images/demo-galaxy-live.png" alt="Particle galaxy with live-coded vortex force field in Emacs SLY" width="720">
</p>

---

## Quick Start

### Prerequisites

- **SBCL** 2.6.x and **Bun** (>= 1.2 — installs Three.js automatically on first run)
- **Bend CLI** matching [`../../BEND_VERSION`](../../BEND_VERSION) on `PATH` (for the proof gate and fetching BendHub handshake packages; on macOS, `bend-check` also uses `gtimeout` from `brew install coreutils`)
- **Emacs SLY** *(optional, for live coding)*: if SLY isn't auto-detected, pass `SLYNK_LOADER=/path/to/sly/slynk/slynk-loader.lisp`

### Run

```sh
cd demos/galaxy
./run.sh                   # emits galaxy.bend & handshake.bend, checks proofs, serves http://127.0.0.1:8765/
GALAXY_N=200000 ./run.sh   # start with 200,000 particles (default: 50,000)
```

Set `GALAXY_PORT` to change the HTTP/WebSocket port. The HUD's third line displays `PROVED` only when `PROOF.bend` passes. When SLY is detected (or `SLYNK_LOADER` is set), `run.sh` starts slynk on port `4006` (override with `GALAXY_SLYNK_PORT`, so it runs cleanly alongside `falling-sand` on `4005`): connect with `M-x sly-connect RET localhost RET 4006`.

### Controls

| Key | Action |
|---|---|
| Drag / Wheel | Orbit camera / zoom |
| `1` / `2` / `3` | Switch to 10,000 / 50,000 / 200,000 particles |
| `R` | Reset galaxy |
| `Space` | Pause / resume |
| `B` | Toggle bloom |
| `Enter` / `Backspace` | When parked without SLY: retry frame / disable failing field |

---

## 4-Part Interactive Tour

### 1. Break the box guard with `NaN` and catch it two ways

Open [`galaxy.bend`](./galaxy.bend) and rewrite `inside` from *"accept inside"* to *"reject outside"*:

```bend
def inside(+a: F32) -> Bool:
  Bool.not(Bool.or(F32.is_lt(a, F32.neg(1.0)), F32.is_gt(a, 1.0)))
```

It looks equivalent — except `NaN` is neither `< -1` nor `> 1`, so it slips through!
1. Run `./bend-check PROOF.bend --verdict` → **`SOME PROOFS FAIL`** at `pos_ok`.
2. Run `./falsify.sh` → feeds 200,000 random cases (with `NaN` and `±Inf` mixed in) through the emitted SBCL code and prints counterexample particles whose positions became `NaN` (`STAYS_IN_BOX` and `RUN_STAYS_IN_BOX` fail).
3. Undo the change: `./bend-check` prints **`ALL PROOFS CHECK`** and `./falsify.sh` reports `failures: NIL`.

### 2. Inspect zero-allocation native floats

Start `./run.sh` and check the HUD: `consed 0 B/frame` and `box + speed guard laws: PROVED`. Press `3` to jump to **200,000 particles** — allocation stays **`0 B/frame`** (measured on Apple Silicon, SBCL pushing 60 FPS):

| Particles | Browser FPS | Core step | Allocated / frame | Sent / frame |
|---:|---:|---:|---:|---:|
| 50,000 | 120 | ~1.0 ms | **0 B** | 781 KB |
| 200,000 | 120 | ~3.6 ms | **0 B** | 3.1 MB |

Inspect the emitted optimization and native assembly:

```sh
bend-emit-cl galaxy.bend out --report pairs
# pairs step [$step]: applied, twin $step$s0_1$mv takes p and f apart and returns the result as values
```

And in SLY: `(disassemble 'bend.galaxy::$step$s0_1$mv)` — unboxed `single-float` registers, zero heap allocation, zero trace of the proof.

### 3. Live-code 3D force fields and shapes over SLY

Open [`examples.lisp`](./examples.lisp) in Emacs (connected to SLY on port `4006`) and evaluate forms with `C-M-x` while the galaxy flies. Every active field compiles into a single zero-allocation Lisp function:

```lisp
;; Spin particles outward into the proved box walls (the disc squares off along the box)
(deffield vortex ((spin 2.0) (grip 0.6))
  (values (* grip (- (* spin (- z)) vx))
          (* grip (- vy))
          (* grip (- (* spin x) vz))))
```

Try **`pulse`** (the galaxy breathes once a second), **`twins`** (two orbiting attractors tear the spiral arms into streams), **`ring`**, and **`shell`** (a sphere collapses to a point and rebounds). Use `(fields well twins)` or `(drop 'pulse)` to mix fields live, and `(use-shape 'spiral)` to reset.

### 4. Break a live field — park, fix, and resume

Evaluate the buggy `ripple` field in [`examples.lisp`](./examples.lisp):

```lisp
(deffield ripple ((strength 0.9))
  (let ((s (* strength (sqrt (- r 0.5)))))
    (values (* s x) (* s y) (* s z))))
```

Inside `r = 0.5`, `(sqrt (- r 0.5))` returns a Common Lisp complex number, triggering a `TYPE-ERROR`:

<p align="center">
  <img src="../../docs/images/demo-galaxy-parked.png" alt="Galaxy parked on live stack in SLY debugger with RETRY-FRAME restart" width="720">
</p>

1. The galaxy freezes on the exact frame that failed (`PARKED ON LIVE STACK - frame #…`, all 50,000 particles intact; the 3D camera still orbits).
2. `sly-db` opens on `FIELD-RIPPLE` with restarts: `RETRY-FRAME`, `DROP-FIELD`, `PAUSE`, and `ABORT`.
3. Wrap `(- r 0.5)` as `(max 0.0 (- r 0.5))`, re-evaluate (`C-M-x`), and pick **`RETRY-FRAME`** — the galaxy resumes smoothly from that frame.

*(Bonus: try evaluating `(deffield kick () (values (/ 1.0 (- r r)) 0.0 0.0))` — because `bend-emit-cl` masks IEEE-754 float traps, `(/ 1.0 0.0)` produces `+Inf`, which never crashes and is safely rejected by the proved Bend core!)*

---

## Physics, Proved Laws & Limits

### Core rules

- **Box**: `[-1, 1]` on each axis (drawn as the blue wireframe). A new position is accepted only when hardware comparisons confirm it lies inside the box; otherwise the particle stays put and bounces on that axis.
- **Speed limit**: a new velocity is kept only when every axis lies within `[-4, 4]`; otherwise the previous velocity stays.
- **Initial field (`well`)**: a harmonic well pulling proportionally to distance, so all three spiral arms rotate together without winding up. Color shifts from blue to orange with speed.

### What Bend proves (`LAWS.bend`)

Six laws hold for every particle, every force (unproved Lisp), and every time step:

| Law | Guarantee |
|---|---|
| `stays_in_box` | A particle in the box remains in the box after one `step` |
| `speed_kept` | A velocity within the speed limit remains within it after one `step` |
| `run_stays_in_box` | A particle in the box stays in it over any sequence of frames |
| `run_none` / `run_one` / `run_split` | Multi-frame stepping is compositional (`run(a ++ b) == run(b, run(a))`) |

**Honest scope limits:**
- Bend's checker treats `F32` arithmetic and comparisons as opaque, so the proofs certify the *guard structure* (a new coordinate is kept only when hardware comparisons accept it; `NaN` fails every comparison and is never accepted).
- The laws guarantee safety bounds, *not* physical realism (a motionless core would also satisfy them).

### Verification commands

```sh
./bend-check PROOF.bend --verdict   # ALL PROOFS CHECK (< 1 s CPU)
./falsify.sh                        # 200,000 random cases in SBCL (NaN and ±Inf mixed in)
./falsify.sh path/to/mutant.bend    # test a mutated core against the laws
./test-server.sh                    # HTTP, RFC 6455 WebSocket handshake, and 0 B/frame check (10k & 200k)
```

*(Note: [`handshake.bend`](./handshake.bend) bridges SHA-1 from `element-crypto` and base64 from `ezhttp` on BendHub directly into `server.lisp` via `bend-emit-cl`.)*

---

## Project Files

| File | Role |
|---|---|
| [`galaxy.bend`](./galaxy.bend) | Pure Bend single-particle physics core (`step`) |
| [`LAWS.bend`](./LAWS.bend), [`PROOF.bend`](./PROOF.bend), `bool_facts.bend` | Formal guard laws and proofs |
| [`falsify.sh`](./falsify.sh), [`falsify.lisp`](./falsify.lisp) | 200,000-case randomized SBCL falsifier |
| [`sim.lisp`](./sim.lisp) | Zero-allocation particle loop and binary frame packing |
| [`server.lisp`](./server.lisp), [`handshake.bend`](./handshake.bend) | Dependency-free SBCL HTTP/WebSocket server + BendHub SHA-1/base64 bridge |
| [`dsl.lisp`](./dsl.lisp) | Live Lisp macros: `deffield`, `defshape`, `fields`, `drop` |
| [`park.lisp`](./park.lisp) | Frame snapshots and Common Lisp condition restarts |
| [`web/index.html`](./web/index.html) | Three.js renderer and HUD |
| [`examples.lisp`](./examples.lisp) | Live-coding forms for parts 3 and 4 of the tour |
