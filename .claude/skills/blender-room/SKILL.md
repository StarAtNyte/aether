---
name: blender-room
description: Build a photoreal, walkable 3D room (or hall, showroom, interior) in Blender from a text prompt or a picture and add it to the studio's Rooms gallery. Use when the user asks for a room, interior or exhibition space made with Blender, wants a photo turned into a 3D room, a realistic or photorealistic room, or to refine, re-light or re-bake an existing Blender room.
---

# A photoreal room in Blender

For a **new** place, indoors or outdoors, use Setwright when it is on this computer (`../setwright` beside this repository, or
`SETWRIGHT_ROOT`): read its `SKILL.md` and follow that instead. What follows is for the rooms made here before.

The bar: photographic, never cartoonish, for every object seen alone from close by, not only in the wide view.

## Make one

    scripts/blender/aha3d/room.sh <room-id> "<description of the room>"

It makes the photo, recovers the camera, has Claude build the scene, refines it object by object until a separate reviewer
passes it, bakes the light, reviews and repairs the baked room the same way, and publishes (commit and push; `NO_PUSH=1` only writes the files). It takes hours: run it in tmux or
in the background and report from its log. It is resumable: run the same command again.

From a picture instead of a description (a photo of a real room, or any image):

    NO_PUSH=1 ROOM_PHOTO=/path/to/picture.jpg scripts/blender/aha3d/room.sh <room-id> ["<what matters in it>"]

The picture fixes one view; what is behind the camera is invented, so say so. Without `NO_PUSH=1` the room and its thumbnail go
into the public gallery: leave it out only when the user asked to publish that picture's room. Give each room a new id.

## Refine one

    scripts/blender/aha3d/room.sh --refine <room-id> ["<what the user wants better, in their words>"]

More rounds of the same review and repair on a finished room, then a new bake and a review of it. Repeat until nothing in the
last review would give the room away; when the user names something, pass it on.

It runs only on the user's own computer. `room.sh --check` lists what is missing. To install AHA-3D, follow
`.agents/skills/aha3d-reconstruct/SKILL.md` in its checkout (`AHA3D_ROOT`); this workflow uses its Pi3X camera and depth step.

Paths of this computer go in `scripts/blender/aha3d/local.env` (copy `local.env.example`). The guide for people, with every tool
and a table of faults and remedies, is [docs/BLENDER_ROOMS.md](../../../docs/BLENDER_ROOMS.md).

Settings: `ROOM_MODEL` (default `opus`, the newest Opus; pass any newer model's name), `ROOM_EFFORT`, `ROOM_ROUNDS`
(most review rounds), `BAKE_ROUNDS` (most repairs after the bake), `BAKE_DENSITY` (texels per metre), `BAKE_SAMPLES`, `BAKE_JOBS`.

## Rules

- [MODELLING.md](../../../scripts/blender/aha3d/MODELLING.md) is the guide for whoever models, including you. Follow it when you
  change a scene by hand, and add to its "What gives a room away" list whatever a new room teaches.
- Never skip the close-ups (`closeups.py`). Look at the sheets yourself before you call a room finished.
- To repair a few objects by hand: work on `runs/<id>/finish/authored.blend` (keep a copy), then
  `BAKE_ONLY=<regex> bake_room.sh` bakes just those into the existing bake.
- Before a full bake, bake the risky parts small with `bake_test.sh` (glass, lamps, flames, cloth, water) and compare them with
  `shots.py`'s renders. Dark lamps, white flames and black glass show only there.
- Two bake processes can take 20 GB of memory: bake one room at a time (`BAKE_JOBS=1` on a smaller computer), and start long
  bakes with `systemd-run --user`, so that a closed session does not stop them.
- Before pushing, open the room in the studio and check: the opening view, Play (you stand on the floor and start inside),
  turning all the way round, the Tour, the time of day, and the walk page (`play.html#t=<slug>&cook=0`).
- After pushing, wait for the deploy and open the live page.
