# Modelling guide

Everything you need to know to describe a building to atelier correctly, in the
order you will need it.

## Units and coordinates

- **Internally: millimetres.** Every length in the document, every dimension in a
  drawing, every export.
- **At the edges: anything.** `3200`, `"3.2m"`, `"320 cm"`, `"10'6\""`, `"10ft 6in"`
  all parse. A bare number is millimetres.
- **Angles: degrees.** `"90"`, `"1.57rad"` and `90` all work.
- **Axes: Z up, right-handed.** X is east, Y is north. This matches IFC, so
  exports need no rotation except glTF (which is Y-up, and the glTF writer
  converts).
- **Areas** are reported in m², **volumes** in m³, in reports only.

## The entity vocabulary

| Kind | Purpose | Required | Common options |
|---|---|---|---|
| `wall` | a partition or facade | `path` | `thickness` 200, `height` 2700, `justify` center, `base` 0, `material`, `tag` |
| `opening` | a hole in a wall | `host`, `width` | `type` door, `height` 2100, `sill` 0, `along`, `edge`, `component`, `swing` |
| `slab` | floor, ceiling, roof | `outline` | `thickness` 200, `top` 0, `holes`, `slope` {angle, dir, pivot} |
| `column` | post | `at` | `w` 300, `d` 300, `shape` rect, `height` 2700, `base` 0 |
| `beam` | lintel or downstand | `from`, `to` | `z` 2700, `w` 200, `d` 400 |
| `stair` | straight run | `at` | `dir` 0, `width` 1000, `rise` 178, `tread` 280, `count` 16 |
| `space` | a room | `outline` | `name`, `number`, `program`, `height` 2700 |
| `instance` | a placed catalog component | `component`, `pos` | `rot`, `z`, `params`, `tag` |
| `mesh` | imported triangles | `vertices`, `faces` | `source` |
| `group` | a container | `children` | `name` |

Every entity may also carry `level`, `tag`, `material`, `name` and `notes`.

## Storeys

A document has one or more `levels`, each with an `elevation` and a `height`.
Every entity carries a `level` and defaults to the **first** level. An entity's
`base` (or `pos[2]`, or `z`) is measured from its storey's elevation, so the
storey elevation is added for you.

```text
atelier.model.patch  { "ops": [ { "op": "push", "path": "levels",
                       "value": { "id": "L2", "name": "Level 2", "elevation": 3000, "height": 2700 } } ] }
atelier.wall.add_rect { "at": [0,0], "width": 10800, "depth": 8200, "level": "L2" }
```

## Walls

`path` is a polyline of 2 or more `[x, y]` points. A multi-segment path makes a
corner; interior joints are butt-joined with a half-thickness extension so the
corner is closed without mitring.

`justify` decides where the path sits inside the wall:

| `justify` | The path is | Use it when |
|---|---|---|
| `center` (default) | the middle of the wall | you dimension to wall centrelines |
| `left` | the left face (wall lies to the left) | you dimension to a face |
| `right` | the right face (wall lies to the right) | `wall.add_rect`, so the walls sit inside the outline |

**Insetting rule.** Because walls straddle their centreline by default, a room
outline must be inset by half the wall thickness from the centreline, or the room
polygon will overlap the wall. This is the single most common source of wrong
areas, wrong daylight ratios and spurious audit findings.

## Openings

```text
atelier.opening.add { "host": "W-0005", "type": "window", "width": 1500, "height": 1500,
                      "sill": 900, "along": 3000, "edge": "center", "component": "window-fixed-1200" }
```

- `along` — millimetres **from the start of the host wall's path**, following it
  around corners.
- `edge` — what `along` refers to: `center` (default), `start`, `end`.
- `type` — `door`, `window`, `pass` (cased opening), `hole`. **Not `kind`**: `kind`
  is the entity kind and passing it is rejected.
- `sill` — height above the wall base. Doors default to 0, windows to 900.
- `height` — the opening height; `head = sill + height`, which must not exceed the
  wall height.
- `component` — a catalog item to place in the opening (frame, leaf, glazing).
- `swing` — `left` or `right`, which determines where the leaf and its arc are
  drawn in plan.

An opening that extends past the end of its wall is **clipped**, and `opening.add`
says so:

```text
{ "id": "O-0011", "head_mm": 2100, "fits_host": true, "clipped": false }
```

If `clipped` is `true`, or `fits_host` is `false`, the opening is partly or wholly
outside its wall. Nothing is drawn for it, no leaf is placed, and it will appear
in the schedules as a hole in nothing. `openingPlacement()` is the single function
that decides this, so the 3D model and the plan can never disagree.

## Rooms

A `space` is an outline plus metadata. It is not a solid: it is a volume of
interest, which is what makes it the right vehicle for areas, daylight, schedules,
the audit and IFC `IfcSpace`.

```text
atelier.space.add { "outline": [[100,100],[6050,100],[6050,4850],[100,4850]],
                    "name": "Living / Kitchen", "number": "01",
                    "program": "habitable", "height": 2700 }
```

`program` values the audit understands: `habitable`, `wet`, `circulation`,
`service`, `unspecified`.

## Tags, materials, components

**Tags** are layers. They control visibility (in 3D and in drawings), they become
DXF layers, and they are the unit of GPU batching — one draw call per
`(tag, transparent)` pair. Start from the shipped convention and do not invent
parallel ones:

`A-WALL-EXTR`, `A-WALL-INTR`, `A-WALL`, `A-DOOR`, `A-GLAZ`, `A-FLOR`,
`A-FLOR-STRS`, `A-ROOF`, `A-AREA`, `S-COLS`, `S-BEAM`, `I-FURN`, `I-CASE`,
`P-FIXT`, `E-LITE`, `A-MESH`, `A-ANNO`.

**Materials** carry colour, roughness, metallic, alpha and `cost_per_m2`. Set
costs and `takeoff.materials` becomes a cost plan.

```text
atelier.material.add    { "id": "oak-engineered", "name": "Engineered oak", "color": "#b8874f",
                          "roughness": 0.55, "cost_per_m2": 78 }
atelier.material.assign { "ids": ["S-0001"], "material": "oak-engineered" }
```

**Components** are parametric boxes generated by name, so a 2 400 mm counter run
and a 1 800 mm one are the same catalog item with different `params`:

```text
atelier.component.list  { "category": "casework" }
atelier.component.place { "component": "counter-run", "pos": [1700, 4700], "rot": 180,
                          "params": { "len": 2400, "doors": 4 } }
```

The catalog covers doors, windows, casework (base runs, wall runs, wardrobes),
furniture (sofa, table, chair, bed) and fixtures (WC, basin, shower, tub), plus a
generic box for everything else.

## Worked example: a two-bedroom flat from nothing

This is `src/demo.js`, the fixture the test suite uses. Follow it and you have a
real model.

```text
# 1. envelope, walls inside the boundary
atelier.model.new    { "name": "Flat" }
atelier.wall.add_rect { "at": [0,0], "width": 10800, "depth": 8200, "thickness": 200, "height": 2700 }

# 2. partitions, straight down the centreline
atelier.wall.add     { "path": [[6200,0],[6200,8200]], "thickness": 100, "tag": "A-WALL-INTR" }
atelier.wall.add     { "path": [[0,5000],[6200,5000]], "thickness": 100, "tag": "A-WALL-INTR" }
atelier.wall.add     { "path": [[3600,5000],[3600,8200]], "thickness": 100, "tag": "A-WALL-INTR" }

# 3. slab and roof over the whole envelope
atelier.slab.add     { "outline": [[0,0],[10800,0],[10800,8200],[0,8200]], "thickness": 200 }

# 4. openings, each on its host wall, positioned along the wall
atelier.opening.add  { "host": "<west>",  "type": "door",   "width": 1000, "along": 1500 }
atelier.opening.add  { "host": "<south>", "type": "window", "width": 1800, "along": 4200, "sill": 900 }
atelier.opening.add  { "host": "<spine>", "type": "door",   "width": 900,  "along": 2000 }
atelier.opening.add  { "host": "<corridor>", "type": "pass", "width": 1200, "along": 2500 }

# 5. rooms, inset by half the wall thickness
atelier.space.add    { "outline": [[100,100],[6150,100],[6150,4950],[100,4950]],
                       "name": "Living / Kitchen", "number": "01", "program": "habitable" }

# 6. furniture and casework
atelier.component.place { "component": "sofa-3", "pos": [2000, 2400] }
atelier.component.place { "component": "bed-double", "pos": [8800, 1900], "rot": 180 }
atelier.component.place { "component": "counter-run", "pos": [1700, 4700], "rot": 180,
                          "params": { "len": 2400, "doors": 4 } }

# 7. check it, then look at the numbers
atelier.model.validate   {}
atelier.view.budget      {}
atelier.audit.standards  {}
atelier.schedule.rooms   {}
atelier.view.plan        {}
```

## Common mistakes

| Symptom | Cause | Fix |
|---|---|---|
| A door is in the schedule but nowhere in the 3D model | the opening is off the end of its wall | read `opening.add`'s `clipped`, then correct `along` |
| Room areas are slightly too big | the outline was not inset by half the wall thickness | inset it |
| Daylight ratio is 0 % | window centrelines sit outside the room polygon | the tool already probes both sides; if it is still 0 the window is in the wrong wall |
| Nothing in the plan | no entity is on the level you asked for | `model.query { "level": "L1" }` |
| An opening `kind` error | `type` and `kind` were confused | use `type` |
| Draw-call warning | too many tags | merge tags that always appear together; one draw call per `(tag, transparent)` pair |
| `wall.add` made a wall in the wrong place | `justify` defaults to `center` | pass `left` or `right` to put the path on a face |
