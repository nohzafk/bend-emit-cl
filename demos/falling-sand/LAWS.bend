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

# Guarantees: a position that held stone before the update holds stone after.
# Why it matters: cooled lava forms solid ground; if stone could move or turn
#   back, scenes built on it would crumble.
law stone_stays:
  for r: U32
  for +tl: S.Cell
  for +tr: S.Cell
  for +bl: S.Cell
  for +br: S.Cell
  {True{} == S.stone_kept(S.Block{tl, tr, bl, br}, S.step_block(r, tl, tr, bl, br)) : Bool}

# Guarantees: when the left column is sand over empty and neither right-hand
#   cell is a wall, the bottom-left cell is sand after the update.
# Why it matters: sand that hovers over a hole is the first bug anyone sees.
law sand_falls_left:
  for r: U32
  for +tr: S.Cell
  for +br: S.Cell
  for h: {False{} == Bool.or(S.is_wall(tr), S.is_wall(br)) : Bool}
  {S.Sand{} == S.bottom_left(S.step_block(r, S.Sand{}, tr, S.Empty{}, br)) : S.Cell}

# Guarantees: when the right column is sand over empty and neither left-hand
#   cell is a wall, the bottom-right cell is sand after the update.
# Why it matters: the same as for the left column; the two columns are
#   handled by different code.
law sand_falls_right:
  for r: U32
  for +tl: S.Cell
  for +bl: S.Cell
  for h: {False{} == Bool.or(S.is_wall(tl), S.is_wall(bl)) : Bool}
  {S.Sand{} == S.bottom_right(S.step_block(r, tl, S.Sand{}, bl, S.Empty{})) : S.Cell}
