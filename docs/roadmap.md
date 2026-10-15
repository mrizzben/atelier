# Roadmap: what is deliberately not built

Every entry names the trigger that would justify building it. Without a trigger,
the answer stays no — this project is small on purpose, and the constraint that
keeps it small is the one that makes it fast on a weak GPU and legible to an
agent.

## Not built, with triggers

### Arbitrary solid booleans (a CSG kernel)

**Today:** openings are 1D interval subtraction on the wall axis, and slab holes
are handled by exact trapezoid decomposition. Every face stays planar, output is
deterministic, and there is no numerical robustness surface.

**Trigger:** a non-rectangular void through a solid that is neither a wall opening
nor a slab hole — for example a diagonal service shaft through a floor slab, or a
subtraction between two imported meshes.

**Shape of the work:** an exact polygon clipper feeding the existing face
pipeline. Not a BSP inside the builders — that would put a numerical robustness
problem in the one place every feature depends on.

### Curved and non-vertical geometry

**Today:** walls are vertical extrusions. A circular column is a 16-gon. Curved
outlines are polylines.

**Trigger:** a real project with a curved wall or a raking element that survives
past schematic design.

**Shape of the work:** a `sweep` entity (profile along a path with a taper) is a
better addition than making `wall` more complex, because it keeps `wall` cheap and
the common case unchanged.

### Textures, baked lighting, ambient occlusion

**Today:** vertex colour, flat shading, one directional light and ambient.

**Trigger:** never, on this hardware. A texture atlas and a shadow map would each
cost more bandwidth than the entire model. If photoreal output is needed, export
glTF and render elsewhere — that is what the format is for.

### Instancing and level of detail

**Today:** repeated components are expanded into the batch. A batch is one draw
call per `(tag, transparent)`, so repetition is cheap in draw calls and expensive
in triangles.

**Trigger:** a model that exceeds the 250 000-triangle budget because of repeated
components rather than imported meshes. At that point: instanced draws for
components, and Uint16 indices for small batches.

### Collaboration and multi-user editing

**Today:** one session, one document, an atomic patch and an undo journal.

**Trigger:** two people needing to edit the same model at the same time.

**Shape of the work:** the journal is already the right primitive — expose it as a
patch log with an append-only ordering and let clients rebase. Do not start with
CRDTs on the whole document.

### Undo across sessions

**Today:** the journal is in memory. Saving writes the document, not the history.

**Trigger:** an agent or user losing work on a crash mid-edit.

**Shape of the work:** serialise the journal alongside the document. The entries
already carry full before-snapshots, so it is a persistence task, not a design one.

### Annotation framework

**Today:** the plan writer emits room names, areas and dimension chains, all
derived. There is no way to place a leader, a tag or a revision cloud.

**Trigger:** issuing a set to a contractor, who will want keynotes.

**Shape of the work:** an `annotation` entity kind that lives on the `A-ANNO` tag
and is drawn by the 2D writers only. Keep it out of the 3D pipeline.

### DWG, Revit, Rhino round trips

**Today:** IFC, DXF, glTF, OBJ, STL, SVG, JSON.

**Trigger:** a consultant who accepts only DWG. DXF opens in every tool that
matters, which is why it was chosen over paying for a DWG library.

### Section poche

**Today:** sections are cut linework plus projected edges. Cut solids are not
filled.

**Trigger:** a section issued as a construction drawing.

**Shape of the work:** closed loop extraction from the cut segments, then a fill.
The cutting code already produces the segments.

### Multi-view sheets and a proper title block editor

**Today:** one view per sheet, or several views composed by `writeSVG`. The title
block has six fixed cells.

**Trigger:** a real drawing register, with sheet numbers and revisions.

## Recently decided

| Decision | Why |
|---|---|
| No runtime dependencies | the whole tool surface is a few thousand lines; a dependency is a supply-chain and a startup cost for nothing |
| glTF over a bespoke web format | one format that every viewer, engine and headset already reads |
| Vertex colour over materials as uniforms | colour in the vertex stream is what permits one draw call per tag |
| Uint32 indices always | a deliberate simplification: a batch under 65 536 vertices could halve its index bytes |
| Trapezoid decomposition over hole bridging | bridging is a heuristic that silently produces overlapping triangles with two or more holes |
| Advisory audit, always labelled | it is a design aid with reference defaults; presenting it as compliance would be malpractice |
| One tool registry, three front doors | MCP, CLI and HTTP cannot drift if they share the implementation |
