# Modelling a photoreal room in Blender

The brief for whoever (person or agent) builds the scene that `room.sh` bakes. `room.sh` takes the scene from
`runs/<id>/finish/authored.blend` in the AHA-3D checkout when it exists.

The bar: rendered in Cycles from the photo's camera the room is very hard to tell from the photo, it still looks real when a
visitor walks around, and nothing looks like a cartoon, up close included.

## Inputs

The photo, its prompt, and the camera and coloured 3D points AHA-3D recovers from it. Fit the camera to the photo's vanishing
lines first; place and size things from the points, not by guess.

## The scene

- Every object in the photo is real geometry, with thickness, bevels, seams, folds and joints. Cloth creases and sags; plants have
  individual, curved, veined leaves of varied size, age and angle; books have covers, page blocks and rounded spines.
- The room is closed: four walls, floor, ceiling, and furniture on the side the photo does not show. The floor object is
  `floor_structure`; nothing else is called "floor...".
- Materials are physically based and at true scale, with varied roughness, bump and wear. The photo is never projected on the scene.
- Light comes from real sources (sun, World, lamps) that match the photo's direction, softness and warmth, through AgX.
- The view outside is the World. Window panes are one thin clear object.
- The scene camera is `Source video camera`; lens shift is fine.

## Rules that the bake needs

- One texture is baked per object: roughly 100 to 500 objects, under about 1.5 million triangles in all. An object over 60,000
  triangles is reduced, so split it (a plant's leaves in groups, one object per cushion).
- Closed meshes with outward normals. No hair, no volumes. Images packed.
- Light is captured from the photo's camera, so reflections do not move.

## Checking

1. Compare with the photo side by side, then in enlarged crops. Fix the largest difference first; repeat at least six times.
2. Render two views from other standing places at eye height.
3. Check every object on its own: `closeups.py` renders each one from close by onto contact sheets. List what looks fake (flat
   or repeated shapes, faceted outlines, plain surfaces, edges too clean, floating or intersecting parts), fix it, render it
   again, until each object passes when seen alone.
4. Say plainly what still differs from the photo.
