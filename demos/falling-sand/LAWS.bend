import Base
import ./sand.bend as S

# Laws of one block update. The host splits the grid into disjoint 2x2
# blocks and updates each exactly once per frame; that split is host code and
# is not proved here.

# Guarantees: for every block and every random word, the update keeps the
#   number of sand cells, of water-or-steam cells, and of lava-or-stone cells.
# Why it matters: a reaction or move that turned two cells into one and an
#   empty cell would make matter vanish from the picture, frame after frame.
law elements_kept:
  for +e: S.Element
  for r: U32
  for +tl: S.Cell
  for +tr: S.Cell
  for +bl: S.Cell
  for +br: S.Cell
  {S.tally(e, S.Block{tl, tr, bl, br}) == S.tally(e, S.step_block(r, tl, tr, bl, br)) : Nat}

# Guarantees: each of the four positions holds a wall after the update
#   exactly when it held one before.
# Why it matters: walls the user drew stay put, and no physics rule can grow
#   or erase one.
law walls_stay:
  for r: U32
  for +tl: S.Cell
  for +tr: S.Cell
  for +bl: S.Cell
  for +br: S.Cell
  {S.walls(S.Block{tl, tr, bl, br}) == S.walls(S.step_block(r, tl, tr, bl, br)) : S.Mask}

# Guarantees: the block holds at least as many stone cells after the update
#   as before.
# Why it matters: stone sinks and moves, but cooled lava never melts back or
#   turns into anything else; the only way the stone count changes is up.
law stone_stays:
  for r: U32
  for +tl: S.Cell
  for +tr: S.Cell
  for +bl: S.Cell
  for +br: S.Cell
  {False{} == Nat.is_lt(S.stones(S.step_block(r, tl, tr, bl, br)), S.stones(S.Block{tl, tr, bl, br})) : Bool}

# Guarantees: when the left column is sand over empty and neither right-hand
#   cell is a wall or stone, the bottom-left cell is sand after the update.
#   (Stone is heavier than sand: stone in the other column may slide into
#   the hole first.)
# Why it matters: sand that hovers over a hole is the first bug anyone sees.
law sand_falls_left:
  for r: U32
  for +tr: S.Cell
  for +br: S.Cell
  for h: {False{} == Bool.or(Bool.or(S.is_wall(tr), S.is_stone(tr)), Bool.or(S.is_wall(br), S.is_stone(br))) : Bool}
  {S.Sand{} == S.bottom_left(S.step_block(r, S.Sand{}, tr, S.Empty{}, br)) : S.Cell}

# Guarantees: when the right column is sand over empty and neither left-hand
#   cell is a wall or stone, the bottom-right cell is sand after the update.
# Why it matters: the same as for the left column; the two columns are
#   handled by different code.
law sand_falls_right:
  for r: U32
  for +tl: S.Cell
  for +bl: S.Cell
  for h: {False{} == Bool.or(Bool.or(S.is_wall(tl), S.is_stone(tl)), Bool.or(S.is_wall(bl), S.is_stone(bl))) : Bool}
  {S.Sand{} == S.bottom_right(S.step_block(r, tl, S.Sand{}, bl, S.Empty{})) : S.Cell}
