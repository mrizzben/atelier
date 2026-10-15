---
name: atelier-documentation
description: Produce a drawing and schedule set from an atelier model — plans, elevations, sections, sheet scale, schedules, the pre-issue check. Use when issuing drawings, producing a set for a client or consultant, or reviewing what is about to be issued.
---

# Producing a drawing set

## When to use

Issuing drawings, handing a set to a consultant, checking a set before it goes
out, or producing the schedules that go with it.

## Concepts

Drawings are **derived**, exactly like geometry. There is no drawing file to keep
in sync: `view.plan`, `view.elevation` and `view.section` build the linework from
the model every time, and the SVG writers lay it out on a titled sheet. Change a
wall and the plan, the elevation, the dimension chain and the schedules all
change with it.

Two properties make this usable in an agent loop:

- A drawing is available as **data** (`view.plan` returns polygons, lines, arcs,
  texts and a machine-readable dimension list) as well as an image. Read the data
  to answer "how wide is that room"; render the SVG to show a human.
- **No GPU is involved.** Plans, elevations, sections and schedules work on a
  machine with no graphics acceleration at all.

## Recipes

A plan sheet at 1:50 on A3:

```text
atelier.view.svg  { "kind": "plan", "scale": 0.02, "paper": "A3",
                    "project": "Ashgrove flat", "title": "Level 1 floor plan",
                    "path": "out/plan-L1.svg" }
```

`scale` is the ratio, not the denominator: 1:50 is `0.02`, 1:100 is `0.01`, 1:75
is `0.01333`. The writer never exceeds the sheet: if the requested scale does not
fit, it fits the drawing and reports the scale it used in the title block.

Elevations and sections:

```text
atelier.view.svg  { "kind": "elevation", "dir": "south", "scale": 0.02, "path": "out/elev-south.svg" }
atelier.view.svg  { "kind": "section",   "axis": "x", "offset": 5400, "scale": 0.02, "path": "out/section.svg" }
```

Read the plan as data — dimensions, room areas and the drawing's extents:

```text
atelier.view.plan  { "level": "L1", "cutHeight": 1200 }
```
`dims` is the useful part: one entry per dimension with `value_mm`, `text`, and
`axis` of `x`, `y`, `area` or `opening`. A room's area dimension also carries
`space` and `name`.

The schedules that belong with the set:

```text
atelier.schedule.rooms       {}
atelier.schedule.doors       {}
atelier.schedule.windows     {}
atelier.schedule.walls       {}
atelier.schedule.components  {}
atelier.takeoff.materials    {}
atelier.report.quantity      {}
```

Write the whole set in one call, including a schedules.json:

```text
atelier.export.all  { "dir": "out/issue-01", "level": "L1", "scale": 0.01333, "paper": "A3" }
```
It returns `written` and `failures`. Treat a non-empty `failures` as a failed
issue, not a warning.

Cut height matters for a plan. The default 1200 mm is the conventional cut for a
floor plan: doors and windows read as gaps, high-level windows read as dashed
lines above the cut. Override it when you mean something else:

```text
atelier.view.plan  { "cutHeight": 2000 }   -> high-level glazing now reads as glazing
```

## Pre-issue checklist

Run these in order. This is the whole review, and it takes one round trip each.

```text
1  model.validate       {}   errors must be 0
2  audit.standards      {}   every remaining error is a stated decision
3  schedule.rooms       {}   areas match the brief; no room is unnamed
4  schedule.doors       {}   every door has a component and a sensible clear width
5  schedule.windows     {}   sill/head heights are deliberate, not defaults
6  takeoff.materials    {}   no surprise "(none)" material and no zero-area rows
7  report.quantity      {}   totals are self-consistent (glazing ratio, volumes)
8  view.plan            {}   the drawing is not empty, dims are present
9  export.all           {}   failures is empty
```

## Worked example: issue revision A

```text
1  model.validate        {}                              -> 0 errors, 0 warnings
2  audit.standards       {}                              -> 1 error: bathroom door at 700 mm clear
3  entity.update         { "id": "O-0010", "fields": { "width": 900 } }
4  audit.standards       {}                              -> clean
5  schedule.doors        {}                              -> confirm the new clear width
6  export.all            { "dir": "out/rev-A", "level": "L1", "scale": 0.01333 }
7  model.history         {}                              -> the change is in the journal, labelled
```

Step 7 matters: the journal is the record of what changed and why. Label your
patches when the change is not self-evident, because the next agent reads them:

```text
atelier.model.patch  { "ops": [ { "op": "update", "id": "O-0010", "fields": { "width": 900 } } ],
                       "label": "widen bathroom door to 900 for accessible clear width" }
```

## Checks

- `export.all` reports `failures: []`.
- The plan is not empty: `view.plan` should return more than a handful of polys.
- Dimension chains exist in both axes and one area dimension per room.
- Every room has a `number` if the set has a room schedule, otherwise the schedule
  and the plan cannot be cross-referenced.
- Nothing in the set depends on a scene, a camera or the viewport. If a drawing
  needs a GPU, it is not a drawing.

## Limitations

- Sections are drawn as cut linework plus the projected edges behind the plane.
  There is no poche fill for the cut solids.
- Elevations remove hidden lines by painter-sorting faces, which is correct for
  opaque material and approximate where glass is involved.
- Text is one font, sized from the drawing scale. There is no annotation
  framework: no leaders, no tags, no revision clouds, no north-point variants.
- Sheet composition is single-view per sheet, except `writeSVG`, which composes
  several views onto one sheet.
