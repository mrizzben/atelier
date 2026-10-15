---
name: atelier-space-planning
description: Plan rooms, circulation and furniture in atelier — area targets, insetting rules, furniture runs, daylight and egress. Use for test fits, layout options, interior layouts and when checking whether a plan actually works.
---

# Space planning and interior layout

## When to use

Test fits, layout options, furniture plans, checking whether a brief fits a
footprint, or when a room "feels wrong" and you need the numbers.

## Concepts

Three derived numbers decide whether a layout works, and atelier computes all
three for you:

- **Area** — `schedule.rooms` gives `area_m2` per room and the total.
- **Daylight ratio** — `glazing_m2 / area`. A habitable room below 8 % is flagged
  by `audit.standards`. Windows are credited to the rooms they actually serve,
  testing both sides of the host wall, so a window between two rooms counts for
  both.
- **Clear dimension** — the tightest bounding dimension of the room, which is
  what the circulation and bathroom rules test.

`program` on a `space` is what the audit keys off: `habitable`, `wet`,
`circulation`, `service`, `unspecified`. Set it honestly or the checks are noise.

## Recipes

Place a furniture run along a wall. `component.place` takes a footprint position;
`layout.snap_to_wall` then aligns it to the wall face and centres it along the
run, which is what you actually mean:

```text
atelier.component.place     { "component": "counter-run", "pos": [1700, 4700], "rot": 180,
                              "params": { "len": 2400, "doors": 4 }, "tag": "I-CASE" }
atelier.layout.snap_to_wall { "ids": ["I-0010"], "wall": "W-0002", "gap": 0 }
```

Upper cabinets sit at height — `component.place` takes a `z`:

```text
atelier.component.place  { "component": "upper-run", "pos": [1700, 4780], "rot": 180,
                          "z": 1450, "params": { "len": 2400, "doors": 3 } }
```

Ask what a room contains and what it is worth:

```text
atelier.model.query   { "kind": "space", "name": "Bedroom" }
atelier.schedule.rooms {}
atelier.report.quantity {}
```

Check one room properly, including whether the glazing is real:

```text
atelier.model.inspect  { "id": "R-0004" }
```
`derived.area_m2`, `derived.min` (the tight dimension), `derived.w`/`derived.h`,
and for the room's windows `spacesForOpening` has already decided which rooms
each window serves.

Find the daylight shortfall before the client does:

```text
atelier.audit.standards { "only": ["daylight", "egress-window", "habitable-area", "corridor-width"] }
```

## Worked example: does a 10 x 8 m flat fit two bedrooms?

```text
1  model.query      { "kind": "space" }            -> read the five room areas
2  report.quantity  {}                             -> 83.16 m2 total, 10.2% glazing
3  schedule.rooms   {}                             -> per-room area, dimensions, glazing ratio
4  audit.standards  {}                             -> what the rules say about it
5  model.inspect    { "id": "R-0004" }             -> the tightest bedroom dimension
```

Then act on what you find. A bedroom at 9 % glazing needs about 0.3 m² more
glass; widening an existing window by 200 mm is usually cheaper than re-planning
the partitions:

```text
atelier.entity.update  { "id": "O-0005", "fields": { "width": 1400 } }
atelier.audit.standards { "only": ["daylight"] }
```

## Reference targets (US IBC/ADA defaults plus common metric practice)

Treat these as design targets, not law. They are what `audit.standards` checks.

| Item | Target | Citation used by the audit |
|---|---|---|
| Door clear width | ≥ 815 mm | ADA 404.2.3 (32 in clear) |
| Accessible route | ≥ 1118 mm | ADA 403.5.1 (44 in) |
| Habitable room area | ≥ 6.5 m² | IBC R304.1 |
| Habitable room width | ≥ 2100 mm | IBC R304.1 |
| Ceiling height, habitable | ≥ 2100 mm | IBC 1208.2 |
| Daylight glazing | ≥ 8 % of floor area | IBC R303.1 |
| Egress window | ≥ 0.53 m² clear, 510 mm min side, sill ≤ 1120 mm | IBC R310.2.1 |
| Stair riser / tread | ≤ 178 mm / ≥ 280 mm | IBC 1011.5.2 |
| Bathroom turning space | ≥ 1500 mm | ADA 603.2.1 |
| Kitchen counter | 600 mm deep, 900 mm high, 100 mm toe kick | practice |
| Wall cabinet | 350 mm deep, 720 mm high, 1450 mm off the floor | practice |

## Checks

- Every room has `program` set, and `number` set if you want a proper schedule.
- Room outlines are inset by half the wall thickness from the wall centreline.
- `audit.standards` errors are zero, or each remaining error is a deliberate,
  stated decision.
- Furniture footprints do not overlap each other or pass through a wall —
  `view.plan` draws them, and `view.pick` can confirm what is where.

## Limitations

- Clear dimensions come from the room's bounding box, not a true minimum width, so
  an L-shaped or diagonal room can report optimistically.
- Furniture is blocks, not clearance volumes. A sofa's footprint does not include
  the space you need in front of it.
- The audit is advisory. It cannot see local amendments, sprinkler trade-offs,
  existing-building allowances or anything else a jurisdiction applies. Never
  present it as a compliance certificate.
