---
name: atelier-modelling
description: How to build a building shell in atelier — walls, openings, slabs, rooms. Use when creating or reshaping geometry, adding doors and windows, or when an opening does not land where you expected.
---

# Modelling in atelier

## When to use

Any time you are creating geometry: a floor plan from a brief, a shell from
dimensions, a test fit, a renovation of an existing outline.

## Concepts

Everything in the document is **intent**, not vertices. A wall knows its path,
thickness and height. Faces, plans, IFC, schedules and quantities are all derived
from that. So editing `thickness` fixes the 3D model, the plan poche, the wall
schedule, the IFC export and the material takeoff in one write.

| Entity | What it is | Key fields |
|---|---|---|
| `wall` | polyline path + thickness + height | `path`, `thickness`, `height`, `justify`, `base` |
| `opening` | a hole in a host wall | `host`, `type`, `width`, `height`, `sill`, `along`, `edge` |
| `slab` | horizontal plate from an outline | `outline`, `holes`, `thickness`, `top`, `slope` |
| `column` | rect or circular prism | `at`, `w`, `d`, `shape`, `height` |
| `beam` | box between two points | `from`, `to`, `z`, `w`, `d` |
| `stair` | straight run of steps | `at`, `dir`, `width`, `rise`, `tread`, `count` |
| `space` | a room: outline + program metadata | `outline`, `name`, `number`, `program`, `height` |
| `instance` | a placed catalog component | `component`, `pos`, `rot`, `params` |
| `mesh` | imported triangle soup | `vertices`, `faces` |

- **Units**: millimetres internally. `3200`, `"3.2m"`, `"320 cm"`, `"10'6\""` all
  work as arguments. Angles are degrees. Z is up; X is east, Y is north.
- **Storeys**: every entity carries a `level` and defaults to the first one.
  Storey elevation is added to Z automatically.
- **Tags** are layers. `A-WALL-EXTR`, `A-WALL-INTR`, `A-DOOR`, `A-GLAZ`,
  `A-FLOR`, `A-AREA`, `I-CASE`, `I-FURN`, `P-FIXT`, `S-COLS`, `S-BEAM`, `A-ANNO`.
- **`justify`** says where the path sits inside the wall: `center` (default),
  `left` (path is the left face), `right` (path is the right face). Use `right`
  for a boundary loop so the walls sit inside the rectangle.

## The opening convention — read this twice

An opening is addressed by its **position along the host wall's path**:

- `along` is measured in mm **from the start of the wall path**, following the
  path around corners.
- `edge` says what `along` refers to: `center` (default, so `along` is the middle
  of the opening), `start`, or `end`.
- The sub-type field is **`type`**: `door`, `window`, `pass` (cased opening) or
  `hole`. It is *not* `kind` — `kind` is the entity kind, and passing `kind`
  throws.
- `sill` is the height above the wall base. Doors default to 0, windows to 900.
- `head` = `sill + height` and must not exceed the wall height.
- An opening that extends past the end of its wall is **clipped**, and
  `opening.add` tells you so with `clipped: true`. A component whose opening is
  entirely outside the wall produces no leaf geometry and nothing is drawn in
  plan. If a door has vanished, this is why.

## Recipes

Close a rectangular room, walls outside the boundary, floor, and a room:

```text
atelier.wall.add_rect   { "at": [0,0], "width": 4000, "depth": 3000, "thickness": 200, "height": 2700 }
atelier.slab.add        { "outline": [[0,0],[4000,0],[4000,3000],[0,3000]], "thickness": 200, "top": 0 }
atelier.space.add       { "outline": [[100,100],[3900,100],[3900,2900],[100,2900]],
                          "name": "Studio", "number": "01", "program": "habitable", "height": 2700 }
```

Note the room outline is inset by **half the wall thickness** (100 mm) from the
wall centreline. Get this wrong and the room swallows the wall, which corrupts
area, perimeter, daylight ratio and the standards audit.

A door and a window in the south wall (which runs from `[0,0]` to `[4000,0]`, so
`along` is simply the X coordinate):

```text
atelier.wall.add     { "path": [[0,0],[4000,0]], "thickness": 200, "height": 2700, "tag": "A-WALL-EXTR" }
atelier.opening.add  { "host": "W-0005", "type": "door",   "width": 900,  "along": 1200, "sill": 0 }
atelier.opening.add  { "host": "W-0005", "type": "window", "width": 1500, "along": 3000, "sill": 900, "height": 1500 }
```

Place furniture and push it against a wall:

```text
atelier.component.place   { "component": "sofa-3", "pos": [2000, 1500], "rot": 0 }
atelier.layout.snap_to_wall { "ids": ["I-0001"], "wall": "W-0005", "gap": 0 }
```

Reshape without redrawing — change a wall thickness everywhere downstream:

```text
atelier.entity.update  { "id": "W-0005", "fields": { "thickness": 250 } }
atelier.model.stats    {}
```

Repeat a bay along a wall:

```text
atelier.entity.copy    { "ids": ["C-0001"], "offset": [3000, 0], "count": 3 }
```

## Worked example: a 4 x 3 m studio with a door and one window

```text
1  model.new             { "name": "Studio" }
2  wall.add_rect         { "at": [0,0], "width": 4000, "depth": 3000, "thickness": 200 }
3  slab.add              { "outline": [[0,0],[4000,0],[4000,3000],[0,3000]], "thickness": 200 }
4  space.add             { "outline": [[100,100],[3900,100],[3900,2900],[100,2900]],
                           "name": "Studio", "number": "01", "program": "habitable" }
5  model.query           { "kind": "wall" }                  -> read the four wall ids
6  opening.add           { "host": "<south wall id>", "type": "door", "width": 1000, "along": 2000 }
7  opening.add           { "host": "<north wall id>", "type": "window", "width": 1800,
                           "along": 2000, "sill": 900, "height": 1500 }
8  model.validate        {}                                   -> must be errors: 0
9  audit.standards       {}                                   -> daylight, area, ceiling height
10 view.plan             {}                                   -> read the derived dimensions
```

## Checks

- `model.validate` reports `errors: 0`. Errors block; warnings are suspicious.
- `model.inspect` on a wall lists its openings with `fits: true` for each one.
  Anything `false` is off the wall and invisible.
- `view.plan` returns a `dims` array. Room areas in it must match your brief.
- `audit.standards` will tell you when a room has become too small or has lost its
  daylight — much faster than eyeballing the numbers.

## Limitations

- No arbitrary boolean operations between solids. Openings are the supported way
  to cut a wall. A hole through a slab is supported via `slab.holes`; a diagonal
  void through a slab is not.
- Wall joints are butt-joined with a half-thickness extension rather than mitred,
  so an angled corner is geometrically closed but not mitred in elevation.
- Curves in an outline are polygonal. `column` circles are 16-gons.
- Multi-segment walls report an approximate volume, because their joint extensions
  overlap and the surface is therefore not the union's boundary.
