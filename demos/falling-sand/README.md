# Falling sand with a proved core

A 512 × 512 falling-sand world. The physics is one Bend function,
`step_block`, which updates one 2×2 block. Bend proves its laws, bend-emit-cl
turns it into Common Lisp, and SBCL runs it in a native SDL3 window at
120 FPS without allocating any memory per frame. While the world runs, you
can reprogram it from Emacs over SLY, and an error in your code freezes the
world on the live stack until you fix it.

## Run it

```sh
brew install sdl3          # once
./run.sh                   # a new random world every start
SAND_SEED=7 ./run.sh       # the same world again
```

`run.sh` emits `sand.bend` into `out/`, runs the proof gate, then opens the
window. The third HUD line shows `PROVED` only when the gate passed. If an
Emacs SLY is installed, `run.sh` also starts slynk on port 4005 (set
`SAND_SLYNK_PORT` to change it). To connect: `M-x sly-connect RET localhost RET 4005`.

The demo needs SBCL 2.6.x, bun, and the Bend toolchain named in
`../../BEND_VERSION`, installed under `$BEND_TOOLCHAINS/bend-<version>/`.

| key | does |
|---|---|
| left mouse | paint with the brush |
| right mouse | erase |
| 1–6 | brush: sand, water, lava, steam, stone, wall |
| 7 | the brush defined last with `defbrush` (no `:at`) |
| U | switch between the values twin `$step_block$mv` and the boxed `$step_block` |
| S | next shader |
| `-` / `=` | fewer / more steps per frame |
| R | new random world |
| C | clear |
| Space | pause |
| Enter / Backspace | when parked and no SLY is connected: retry / skip the frame |
| Esc | quit |

## The world

There are seven materials: empty, sand, water, lava, steam, stone and wall.

- **Density:** steam < empty < water = lava < sand < stone. A heavier cell
  sinks through a lighter one, straight down or diagonally.
- **Lava and water:** when they touch, the water boils to steam. In one
  contact in 64 the lava also cools to stone. The stone sinks.
- **Steam:** rises, and condenses back to water in one block in 64 per step.
- **Walls:** never move.

The random world (`scene.lisp`) is built so that these reactions are the
main event:

- Wall hills hold a big lava lake, a small lava lake and a water lake.
- A hopper hangs a short height above each lake. Water drains onto the
  lava lakes, and lava drains onto the water lake.
- Steam rises from the lakes, rains back, and boils again.
- The lakes keep boiling for a minute or two, until all the lava has
  turned to stone.

## What is proved

`LAWS.bend` holds five laws about one block update, for every block and every
random word `r`:

| law | says |
|---|---|
| `elements_kept` | the number of sand cells, of water-or-steam cells and of lava-or-stone cells stays the same |
| `walls_stay` | each position holds a wall after the update exactly when it held one before |
| `stone_stays` | the block's stone count never decreases: stone moves, but never melts |
| `sand_falls_left` / `sand_falls_right` | sand over an empty cell falls, when the other column holds no wall or stone |

The laws hold for one block. Keeping matter constant across the whole grid
also depends on the host: each frame, Lisp code splits the grid into
disjoint blocks and updates each block exactly once. That split is not
proved. To check it, the HUD's second line compares a census of the grid
with a ledger of everything the brushes added or removed.

```sh
./bend-check PROOF.bend --verdict              # ALL PROOFS CHECK, under 1 s of CPU
python3 gen_cell_facts.py > cell_facts.bend    # after every change to sand.bend
sbcl --script exhaust.lisp out                 # every block x 2^16 values of r, through the emitted Lisp
```

`cell_facts.bend` is generated from `sand.bend`. If you change `sand.bend`
and forget to regenerate it, the gate fails; it never passes by mistake.

| file | role |
|---|---|
| `sand.bend` | the physics core |
| `LAWS.bend`, `PROOF.bend`, `cell_facts.bend`, `nat_facts.bend` | the laws and their proof |
| `world.lisp` | grid, Margolus sweep, ledger |
| `scene.lisp` | random world |
| `dsl.lisp` | `defshader`, `defbrush`, `defscene` |
| `park.lisp` | frame snapshots and the restarts |
| `main.lisp`, `sdl3.lisp` | window and HUD |
| `examples.lisp` | the forms evaluated in acts 3 and 4 |

## Screencast script

These numbers were measured on an Apple Silicon Mac at 2 steps per frame, seed 7. The FPS is
the window's refresh rate. The simulation runs on its own thread.

| path | FPS | step | allocated per frame |
|---|---|---|---|
| `$step_block$mv` | 120 | ~1.7 ms | 0 B |
| `$step_block` (boxed, U) | 120 | ~1.9 ms | ~6.3 MB |

### Act 1: the proved core

1. Show `sand.bend`, then `LAWS.bend`.
2. Plant the bug: in `boil`, change `Steam{}` to `Empty{}`, so boiling
   water vanishes. Then run:

   ```sh
   python3 gen_cell_facts.py > cell_facts.bend && ./bend-check PROOF.bend --verdict
   ```

   The output is `SOME PROOFS FAIL`, at the H2O case of the reaction table.
3. Undo the change and run the same two commands. The output is
   `ALL PROOFS CHECK`.

### Act 2: down to the metal

1. Run `./run.sh`. The lakes start boiling at once.
2. Point at the HUD:
   - `CONSED/FRAME 0 B`;
   - the ledger line, `ok` for all four elements;
   - `PROVED`.
3. Run `bun ../../src/cli.js sand.bend out --report`. It prints the line
   `twin $step_block$mv returns the result as values`.
4. In the REPL, run `(disassemble 'bend.sand::$step_block$mv)`.
5. Press U. `CONSED/FRAME` jumps to about 6 MB and the step gets about
   13% slower. The FPS stays at 120, so describe this toggle by the bytes,
   not by the speed.

### Act 3: up into Lisp

Connect SLY, then in `examples.lisp` evaluate each form with `C-M-x`:

1. `thermal-glow`: the picture changes to a heat map in the next frame.
2. `ember-glow`: lava and steam light up the walls and the air around
   them, and everything unlit goes dark. Each cell reads 24 of its
   neighbours with `around`; the shader takes about 4.4 ms a frame, still
   0 B, and the world keeps its 120 frames a second.
3. `volcano`: an emitter sweeps across the top and pours lava and sand.
4. `confetti`: press 7, then paint.
5. `hourglass`: replaces the world.

The ledger stays `ok` throughout, because every brush writes through
`put-cell`.

### Act 4: park and restart

1. Press R for a fresh world with lava, then evaluate the `heat-wave` shader
   at the end of `examples.lisp`.
2. The world freezes on the frame that hit the error. A red banner shows
   `PARKED ON LIVE STACK - frame #…` and `DIVISION-BY-ZERO in shader-heat-wave`.
3. The SLY debugger opens with the restarts RETRY-FRAME, USE-CLASSIC-SHADER,
   STOP-EMITTERS and SKIP-FRAME. The backtrace shows `SHADER-HEAT-WAVE`.
4. Change `(mod x 64)` to `(1+ (mod x 64))`, evaluate it, and pick
   RETRY-FRAME. The world continues from the same frame: nothing is lost,
   and the ledger is still `ok`.
