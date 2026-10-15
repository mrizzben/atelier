---
name: atelier-formats
description: Move an atelier model in and out of IFC, DXF, glTF, OBJ, STL and JSON — what survives, what is lost, and which format to pick for coordination, drawings, web or fabrication.
---

# Formats and interchange

## When to use

Handing a model to a consultant, importing a survey or a supplier's product,
sending something to a renderer or an AR viewer, or preparing a file for printing.

## Concepts

The native format (`atelier/1`, JSON) is the only lossless one: it stores intent
(a wall with a thickness), and every other format stores the derived geometry, so
the round trip back loses the intent.

| Format | Pick it when | Lossy because |
|---|---|---|
| `json` | you are saving, diffing, or handing the model to another agent | — lossless |
| `ifc` | coordination with other disciplines, BIM review, a client's CDE | materials become flat colours; no styles, no scenes, no drawings |
| `dxf` | another office works in AutoCAD, or you need drawings in a CAD tool | drawings are linework; 3D becomes flat faces; tag names survive as layers |
| `gltf` | a web viewer, AR/VR, a real-time renderer | no semantic structure: tags become mesh names, thickness becomes geometry |
| `obj` | a DCC tool such as Blender or Rhino | same as glTF, plus no units are declared in the file |
| `stl` | fabrication, CNC, 3D printing | no layers, no materials, no units — one triangle soup |
| `svg` | issuing a drawing to a human or a print workflow | vector linework only, one view per sheet |

## Recipes

```
atelier.export.ifc   { "path": "out/model.ifc", "level": "L1" }
atelier.export.dxf   { "path": "out/plan.dxf", "level": "L1" }
atelier.export.gltf  { "path": "out/model.gltf" }
atelier.export.obj   { "path": "out/model.obj" }
atelier.export.stl   { "path": "out/model.stl", "binary": true }
atelier.export.json  { "path": "out/model.json" }
```

Write the whole set, plus schedules and a validation report, in one call:

```
atelier.export.all  { "dir": "out/issue-01", "level": "L1", "scale": 0.01333, "paper": "A3" }
```

Import a survey, a supplier's product or a mesh from another tool. Imported
geometry arrives as a single `mesh` entity on the `A-MESH` tag — it is *not*
semantic, so it has no thickness, no schedule entry and no room area:

```
atelier.import.file  { "path": "survey/plot-14.dxf", "format": "dxf" }
atelier.import.file  { "path": "products/wc.obj", "tag": "P-FIXT" }
atelier.model.query  { "kind": "mesh" }
```

## Worked example: an IFC coordination handover

```text
1  model.validate   {}                                    -> 0 errors before you export anything
2  audit.standards  {}                                    -> resolve or state the findings
3  model.describe   { "detail": "full" }                   -> confirm every material has a real name
4  export.ifc       { "path": "out/model.ifc", "level": "L1" }
5  report.quantity  {}                                     -> the numbers the other discipline will ask for
```

Then, in the receiving tool, the model arrives as a project with one building,
one storey per level, walls as `IfcWallStandardCase`, slabs, openings as
`IfcOpeningElement` with `IfcRelVoidsElement`, doors and windows filling them, and
rooms as `IfcSpace`. GUIDs are derived from entity ids, so re-exporting after an
edit keeps the same identity for everything you did not touch — which is what
makes an updated IFC a proper revision rather than a new building.

## Checks

- `model.validate` is clean before exporting. A broken model exports happily and
  the error only appears downstream.
- Imported meshes are on their own tag so you can hide them and get the semantic
  model back.
- A round trip that matters (glTF, OBJ, STL) preserves triangle count. If it does
  not, the writer has a bug — that is one of the project's regression tests.
- Units: IFC declares millimetres, DXF sets `$INSUNITS`, glTF has no unit
  (it is metres by convention, so scale on import) and STL has none at all.

## Limitations

- IFC export covers the coordination subset: spatial structure, walls, slabs,
  openings, doors, windows, spaces and materials. No profiles beyond rectangles,
  no layers/annotations, no schedules, no property sets beyond the minimum, no
  `IfcOwnerHistory` chain.
- Import is one-way geometry: DXF comes in as linework, OBJ/STL/glTF as a mesh.
  Nothing is converted back into walls or rooms.
- There is no DWG (proprietary, licensed) and no Revit/Rhino round trip.
- Materials export as colour plus roughness/metallic. There is no texture, no UV
  and no appearance-asset support anywhere in the project, by design — textures
  are the first thing that breaks a small GPU.
