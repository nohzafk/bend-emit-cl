import Base

# Falling sand on a Margolus 2x2 neighbourhood. The host splits the grid into
# disjoint 2x2 blocks (offset by one cell on odd frames) and calls step_block
# once per block with a fresh random word r. Everything the physics decides
# happens here; the laws in LAWS.bend hold for every block and every r.

type Cell is Data:
  Empty{}
  Sand{}
  Water{}
  Lava{}
  Steam{}
  Stone{}
  Wall{}

type Block is Data:
  Block{tl: Cell, tr: Cell, bl: Cell, br: Cell}

# ---------------------------------------------------------------------------
# Cell properties

# Stone and walls never move.
def mobile(c: Cell) -> Bool:
  match c:
    case Stone{}:
      False{}
    case Wall{}:
      False{}
    case _:
      True{}

# Liquids and steam flow sideways.
def fluid(c: Cell) -> Bool:
  match c:
    case Water{}:
      True{}
    case Lava{}:
      True{}
    case Steam{}:
      True{}
    case _:
      False{}

def is_empty(c: Cell) -> Bool:
  match c:
    case Empty{}:
      True{}
    case _:
      False{}

# Density: steam < empty < water = lava < sand. Fixed cells never compare,
# because only mobile cells move.
def rank(c: Cell) -> Nat:
  match c:
    case Steam{}:
      0n
    case Empty{}:
      1n
    case Water{}:
      2n
    case Lava{}:
      2n
    case Sand{}:
      3n
    case _:
      4n

# ---------------------------------------------------------------------------
# Moves. Every move is a swap of two cells, and only of two mobile cells.

def swap_if(g: Bool, a: Cell, b: Cell) -> Cell & Cell:
  match g:
    case False{}:
      (a, b)
    case True{}:
      (b, a)

# Swap a and b when the stage wants it and both can move.
def swap_when(w: Bool, +a: Cell, +b: Cell) -> Cell & Cell:
  swap_if(Bool.and(mobile(a), Bool.and(mobile(b), w)), a, b)

# a sits above (or diagonally above) b and is denser: they trade places.
def sinks(+a: Cell, +b: Cell) -> Bool:
  Nat.is_lt(rank(b), rank(a))

# Sideways flow. A fluid cell next to an empty one trades places with it when
# go is set. The host shifts the block grid one column every pass and one row
# every second pass, so a cell that moved left lands on the right side of its
# next block, in the same row, and moves left again: it keeps its direction
# until something stops it or go is unset.
# Steam drifts freely. Water and lava move only when something drives them:
# in the top row the cell under the mover must hold (not empty, not steam),
# and in the bottom row the cell above the mover must be liquid, the weight
# that pushes it. A falling drop has neither, so it falls straight.
def liquid(c: Cell) -> Bool:
  match c:
    case Water{}:
      True{}
    case Lava{}:
      True{}
    case _:
      False{}

def is_steam(c: Cell) -> Bool:
  match c:
    case Steam{}:
      True{}
    case _:
      False{}

def holds(c: Cell) -> Bool:
  match c:
    case Empty{}:
      False{}
    case Steam{}:
      False{}
    case _:
      True{}

# Whether a cell may move sideways, given whether its liquid condition holds.
def drifts(+c: Cell, ok: Bool) -> Bool:
  Bool.or(is_steam(c), Bool.and(liquid(c), ok))

# One row's pair a b may trade places: one of them drifts into the other.
def flows(go: Bool, +a: Cell, oka: Bool, +b: Cell, okb: Bool) -> Bool:
  Bool.and(go, Bool.or(Bool.and(drifts(a, oka), is_empty(b)), Bool.and(drifts(b, okb), is_empty(a))))

# ---------------------------------------------------------------------------
# Transformations. Each keeps the element a cell is made of.

# Lava touching water: lava cools to stone, water boils to steam.
def heat(+c: Cell) -> Cell:
  match c:
    case Lava{}:
      Stone{}
    case Water{}:
      Steam{}
    case _:
      c

def lava_water(+a: Cell, +b: Cell) -> Bool:
  match a b:
    case Lava{} Water{}:
      True{}
    case Water{} Lava{}:
      True{}
    case _ _:
      False{}

def react_if(g: Bool, +a: Cell, +b: Cell) -> Cell & Cell:
  match g:
    case False{}:
      (a, b)
    case True{}:
      (heat(a), heat(b))

def react(+a: Cell, +b: Cell) -> Cell & Cell:
  react_if(lava_water(a, b), a, b)

# Steam condenses back to water.
def condense1(+c: Cell) -> Cell:
  match c:
    case Steam{}:
      Water{}
    case _:
      c

def condense(g: Bool, +c: Cell) -> Cell:
  match g:
    case False{}:
      c
    case True{}:
      condense1(c)

# ---------------------------------------------------------------------------
# Rebuilding a block from the pairs a stage produced.

def row_put(top: Cell & Cell, bot: Cell & Cell) -> Block:
  (tl, tr) = top
  (bl, br) = bot
  Block{tl, tr, bl, br}

def col_put(left: Cell & Cell, right: Cell & Cell) -> Block:
  (tl, bl) = left
  (tr, br) = right
  Block{tl, tr, bl, br}

# The pair is (tl, br).
def diag_a_put(p: Cell & Cell, tr: Cell, bl: Cell) -> Block:
  (tl, br) = p
  Block{tl, tr, bl, br}

# The pair is (tr, bl).
def diag_b_put(p: Cell & Cell, tl: Cell, br: Cell) -> Block:
  (tr, bl) = p
  Block{tl, tr, bl, br}

# ---------------------------------------------------------------------------
# Stages

def react_rows(b: Block) -> Block:
  match b:
    case Block{tl, tr, bl, br}:
      row_put(react(tl, tr), react(bl, br))

def react_cols(b: Block) -> Block:
  match b:
    case Block{tl, tr, bl, br}:
      col_put(react(tl, bl), react(tr, br))

def condense_all(+g: Bool, b: Block) -> Block:
  match b:
    case Block{tl, tr, bl, br}:
      Block{condense(g, tl), condense(g, tr), condense(g, bl), condense(g, br)}

def fall(b: Block) -> Block:
  match b:
    case Block{+tl, +tr, +bl, +br}:
      col_put(swap_when(sinks(tl, bl), tl, bl), swap_when(sinks(tr, br), tr, br))

def slide_a(b: Block) -> Block:
  match b:
    case Block{+tl, tr, bl, +br}:
      diag_a_put(swap_when(sinks(tl, br), tl, br), tr, bl)

def slide_b(b: Block) -> Block:
  match b:
    case Block{tl, +tr, +bl, br}:
      diag_b_put(swap_when(sinks(tr, bl), tr, bl), tl, br)

# d picks the diagonal: False tl->br, True tr->bl.
def slide(d: Bool, b: Block) -> Block:
  match d:
    case False{}:
      slide_a(b)
    case True{}:
      slide_b(b)

def spread(+go: Bool, b: Block) -> Block:
  match b:
    case Block{+tl, +tr, +bl, +br}:
      row_put(swap_when(flows(go, tl, holds(bl), tr, holds(br)), tl, tr), swap_when(flows(go, bl, liquid(tl), br, liquid(tr)), bl, br))

# ---------------------------------------------------------------------------
# The random word r: bit 0 picks the diagonal, sideways flow happens unless
# bits 1..3 are all zero (7 blocks in 8), and steam condenses when bits 4..9
# are all zero (1 block in 64).

def bit_set(+r: U32, +m: U32) -> Bool:
  Bool.not(U32.is_eq(U32.and(r, m), 0))

def condenses(+r: U32) -> Bool:
  U32.is_eq(U32.and(r, 1008), 0)

def step(+r: U32, b: Block) -> Block:
  spread(bit_set(r, 14), slide(bit_set(r, 1), fall(condense_all(condenses(r), react_cols(react_rows(b))))))

# The entry point the host calls once per block.
def step_block(+r: U32, tl: Cell, tr: Cell, bl: Cell, br: Cell) -> Block:
  step(r, Block{tl, tr, bl, br})

# The byte the host stores for a cell.
def code(c: Cell) -> U32:
  match c:
    case Empty{}:
      0
    case Sand{}:
      1
    case Water{}:
      2
    case Lava{}:
      3
    case Steam{}:
      4
    case Stone{}:
      5
    case Wall{}:
      6

def pack(b: Block) -> U32:
  match b:
    case Block{tl, tr, bl, br}:
      U32.or(code(tl), U32.or(U32.shln(code(tr), 8n), U32.or(U32.shln(code(bl), 16n), U32.shln(code(br), 24n))))

# The updated block as four bytes, tl lowest. Because this caller takes
# step_block's result apart, bend-emit-cl also gives step_block a twin that
# returns the four cells as values instead of a Block.
def step_packed(+r: U32, tl: Cell, tr: Cell, bl: Cell, br: Cell) -> U32:
  pack(step_block(r, tl, tr, bl, br))

# ---------------------------------------------------------------------------
# Predicates the laws are stated with.

type Element is Data:
  ESand{}
  EH2O{}
  ERock{}

# 1 when the cell is made of element e: water and steam are H2O, lava and
# stone are rock.
def made_of(e: Element, c: Cell) -> Nat:
  match e c:
    case ESand{} Sand{}:
      1n
    case EH2O{} Water{}:
      1n
    case EH2O{} Steam{}:
      1n
    case ERock{} Lava{}:
      1n
    case ERock{} Stone{}:
      1n
    case _ _:
      0n

# How many of the block's four cells are made of e.
def tally(+e: Element, b: Block) -> Nat:
  match b:
    case Block{tl, tr, bl, br}:
      Nat.add(Nat.add(made_of(e, tl), made_of(e, bl)), Nat.add(made_of(e, tr), made_of(e, br)))

def is_wall(c: Cell) -> Bool:
  match c:
    case Wall{}:
      True{}
    case _:
      False{}

def is_stone(c: Cell) -> Bool:
  match c:
    case Stone{}:
      True{}
    case _:
      False{}

type Mask is Data:
  Mask{tl: Bool, tr: Bool, bl: Bool, br: Bool}

def walls(b: Block) -> Mask:
  match b:
    case Block{tl, tr, bl, br}:
      Mask{is_wall(tl), is_wall(tr), is_wall(bl), is_wall(br)}

# False only when a was stone and b is not.
def stone_kept1(a: Cell, b: Cell) -> Bool:
  match a:
    case Stone{}:
      is_stone(b)
    case _:
      True{}

# Every position that held stone in x holds stone in y.
def stone_kept(x: Block, y: Block) -> Bool:
  match x y:
    case Block{xtl, xtr, xbl, xbr} Block{ytl, ytr, ybl, ybr}:
      Bool.and(Bool.and(stone_kept1(xtl, ytl), stone_kept1(xtr, ytr)), Bool.and(stone_kept1(xbl, ybl), stone_kept1(xbr, ybr)))

def bottom_left(b: Block) -> Cell:
  match b:
    case Block{tl, tr, bl, br}:
      bl

def bottom_right(b: Block) -> Cell:
  match b:
    case Block{tl, tr, bl, br}:
      br
