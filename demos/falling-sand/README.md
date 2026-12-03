# Falling Sand — Proved Core, 120 FPS, Live Code

A 512 × 512 falling-sand simulation (262,144 cells, 7 materials) built around a single Bend 2 function, `step_block`, that updates one 2 × 2 block at a time.

- **Proved in Bend 2**: 5 conservation and gravity laws checked for *every* 2 × 2 block and *every* random word.
- **Native speed, zero garbage**: `bend-emit-cl` unboxes `step_block` into four plain SBCL multiple values (`$step_block$mv`), stepping the world in a native SDL3 window at **120 FPS and 0 bytes allocated per frame**.
- **Live Lisp DSL & stack parking**: write shaders, brushes, and scenes live over Emacs SLY; a bug in your Lisp code freezes the world mid-fall on its live stack until you fix it and pick `RETRY-FRAME`.

<p align="center">
  <img src="../../docs/images/demo-falling-sand.png" alt="Falling sand running at 121 FPS with 0 bytes/frame and proved laws" width="720">
</p>

---

## Quick Start

### Prerequisites

- **SBCL** 2.6.x and **Bun** (>= 1.2)
- **SDL3**: `brew install sdl3` on macOS (or your OS package manager's SDL3 shared library)
- **Bend CLI** matching [`../../BEND_VERSION`](../../BEND_VERSION) on `PATH` (for the proof gate; on macOS, `bend-check` also uses `gtimeout` from `brew install coreutils`)
- **Emacs SLY** *(optional, for live coding)*: if SLY isn't auto-detected, pass `SLYNK_LOADER=/path/to/sly/slynk/slynk-loader.lisp`

### Run

```sh
cd demos/falling-sand
./run.sh                   # emits sand.bend, runs the proof gate, opens the SDL3 window
SAND_SEED=7 ./run.sh       # deterministic world from seed 7
```

The third HUD line shows `PROVED` only when `PROOF.bend` passes the proof gate. When SLY is detected (or `SLYNK_LOADER` is set), `run.sh` starts a slynk server on port `4005` (override with `SAND_SLYNK_PORT`): connect from Emacs with `M-x sly-connect RET localhost RET 4005`.

### Controls

| Key | Action |
|---|---|
| Left mouse | Paint with active brush |
| Right mouse | Erase |
| `1`–`6` | Brush: sand, water, lava, steam, stone, wall |
| `7` | Last mouse brush defined with `defbrush` (no `:at`) |
| `U` | Toggle between unboxed `$step_block$mv` (0 B/frame) and boxed `$step_block` (~6.3 MB/frame) |
| `S` | Cycle shaders |
| `-` / `=` | Fewer / more simulation steps per frame |
| `R` | Generate a new random world |
| `C` | Clear the grid |
| `Space` | Pause / resume |
| `Enter` / `Backspace` | When parked without SLY: retry / skip the failing frame |
| `Esc` | Quit |

---

## 4-Part Interactive Tour

### 1. Break a proof and watch the kernel catch it

Open [`sand.bend`](./sand.bend) and [`LAWS.bend`](./LAWS.bend). In `boil`, change `Steam{}` to `Empty{}` so boiling water vanishes, then re-run the proof gate:

```sh
python3 gen_cell_facts.py > cell_facts.bend && ./bend-check PROOF.bend --verdict
```

Bend prints **`SOME PROOFS FAIL`** on the H2O conservation case. Undo the edit and re-run — it prints **`ALL PROOFS CHECK`** in under 1 second of CPU.

### 2. Inspect zero-allocation native execution

Start `./run.sh` and watch the HUD: `CONSED/FRAME 0 B`, `PROVED`, and `ok` on every material in the ledger.

Press **`U`** while the lakes boil to switch live between the unboxed multiple-value twin and the boxed struct version (measured on Apple Silicon at 2 steps/frame, seed 7):

| Path | FPS | Step time | Allocated / frame |
|---|---:|---:|---:|
| `$step_block$mv` (unboxed values) | 120 | ~1.7 ms | **0 B** |
| `$step_block` (boxed struct, key `U`) | 120 | ~1.9 ms | **~6.3 MB** |

<p align="center">
  <img src="../../docs/images/boxed-vs-values.png" alt="Boxed struct return (6.2 MB/frame) vs bend-emit-cl multiple values (0 B/frame)" width="640">
</p>

You can inspect what `bend-emit-cl` and SBCL actually generated:

```sh
bend-emit-cl sand.bend out --report pairs
# pairs step_block [$step_block]: applied, twin $step_block$mv returns the result as values
```

And in the SLY REPL: `(disassemble 'bend.sand::$step_block$mv)`.

### 3. Live-code shaders, brushes, and scenes over SLY

Open [`examples.lisp`](./examples.lisp) in Emacs (connected to SLY on port `4005`) and evaluate forms one by one with `C-M-x` while the simulation runs:

- **`thermal-glow`** and **`ember-glow`**: hot-swap the pixel shader (`ember-glow` samples 24 neighbors per cell for lava lighting while staying at 120 FPS and 0 B/frame).
- **`volcano`**: add a sweeping lava-and-sand emitter live:
  ```lisp
  (defbrush volcano :radius 6 :mix ((lava 7) (sand 3)) :rate 4
    :at ((+ 256 (* 150 (sin (* 0.7 time)))) 30))
  ```
- **`confetti`** (press `7` and paint) and **`hourglass`** (rebuilds the scene as a sand hourglass).

Because every brush writes through `put-cell`, the conservation ledger stays `ok` throughout.

### 4. Break live code — park, fix, and resume mid-fall

Press `R` for a fresh world with lava, then evaluate the buggy `heat-wave` shader at the bottom of [`examples.lisp`](./examples.lisp):

```lisp
(defshader heat-wave (cell x)
  (cell-case cell
    (lava (rgb 255 (truncate 2048 (mod x 64)) 0))
    (t (base cell))))
```

Every 64th column divides by zero:
1. The window freezes mid-fall with a red banner: `PARKED ON LIVE STACK` (`DIVISION-BY-ZERO in shader-heat-wave`).
2. `sly-db` opens with restarts: `RETRY-FRAME`, `USE-CLASSIC-SHADER`, `STOP-EMITTERS`, and `SKIP-FRAME`.
3. Fix `(mod x 64)` to `(1+ (mod x 64))`, re-evaluate it (`C-M-x`), and pick **`RETRY-FRAME`**.
4. The world resumes from that exact frame with nothing lost and the ledger still `ok`.

---

## World Rules & Proved Laws

### Materials & reactions

Seven materials ordered by density (`steam < empty < water = lava < sand < stone`; `wall` never moves):
- Heavier cells sink through lighter ones straight down or diagonally.
- **Lava + water**: water boils to steam; in 1 contact in 64, lava cools to sinking stone.
- **Steam**: rises and condenses back to water in 1 block in 64 per step.
- The random world (`scene.lisp`) hangs water and lava hoppers above walled lakes so reactions boil continuously until the lava turns to stone.

### What Bend proves (`LAWS.bend`)

Five laws hold for every 2 × 2 block and every random word `r`:

| Law | Guarantee |
|---|---|
| `elements_kept` | Counts of `sand`, `water + steam`, and `lava + stone` never change |
| `walls_stay` | Every cell holds a wall after the update iff it held one before |
| `stone_stays` | Stone count never decreases (stone moves, never melts) |
| `sand_falls_left` / `sand_falls_right` | Sand over an empty cell falls when the other column holds no wall or stone |

*(Scope note: the proofs cover one 2 × 2 block update. Splitting the 512 × 512 grid into disjoint Margolus blocks is unproved Lisp host code, continuously cross-checked live by the HUD's grid census vs. brush ledger.)*

### Verification commands

```sh
./bend-check PROOF.bend --verdict              # ALL PROOFS CHECK (< 1 s CPU)
python3 gen_cell_facts.py > cell_facts.bend    # regenerate after editing sand.bend
sbcl --script exhaust.lisp out                 # exhaustive check: every block × 2^16 random words in SBCL
```

*(If you edit `sand.bend` without regenerating `cell_facts.bend`, the gate fails rather than passing silently.)*

---

## Project Files

| File | Role |
|---|---|
| [`sand.bend`](./sand.bend) | Pure Bend 2×2 Margolus physics core (`step_block`) |
| [`LAWS.bend`](./LAWS.bend), [`PROOF.bend`](./PROOF.bend), `cell_facts.bend`, `nat_facts.bend` | Formal laws and kernel-checked proofs |
| [`world.lisp`](./world.lisp), [`scene.lisp`](./scene.lisp) | 512×512 grid, Margolus sweep, conservation ledger, random scene generator |
| [`dsl.lisp`](./dsl.lisp) | Live Lisp macros: `defshader`, `defbrush`, `defscene` |
| [`park.lisp`](./park.lisp) | Frame snapshots and Common Lisp condition restarts |
| [`main.lisp`](./main.lisp), [`sdl3.lisp`](./sdl3.lisp) | Native SDL3 window, renderer, and HUD |
| [`examples.lisp`](./examples.lisp) | Live-coding forms for parts 3 and 4 of the tour |
