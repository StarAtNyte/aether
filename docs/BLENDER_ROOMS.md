# Photoreal rooms with Blender

How to make a room like the Winter Library or the Golden Hour Kitchen with Aether: from a description or a picture, modelled in
Blender by Claude Code, lit by Cycles, walkable in the browser by day and by night.

This runs on your own computer. The hosted studio shows finished rooms; it cannot make them.

## What you need

| | Notes |
| --- | --- |
| An NVIDIA graphics card | The rooms in the gallery were made on an RTX 4090 with 32 GB of RAM, on Linux. Nothing smaller has been tried |
| [Blender](https://www.blender.org/download/) 5.2 | |
| [AHA-3D](https://github.com/KevinXu02/aha-3d) with Pi3X (SAM3 is not needed) | Recovers the camera from the picture. Follow its setup guide until `configs/runtime.local.json` works |
| [Claude Code](https://code.claude.com), signed in | Models and reviews the room. A room takes hours of agent work and uses your plan or API credit |
| Codex, signed in | Only to make a picture from a description. Not needed when you bring your own picture |

Then, in your copy of this repository:

```bash
npm ci
cp scripts/blender/aha3d/local.env.example scripts/blender/aha3d/local.env   # fill in your paths
scripts/blender/aha3d/room.sh --check                                        # prints what is missing; nothing when all is there
```

## Make a room

Ask Claude Code in this repository, for example *"make a photoreal room: a small Japanese tea room at dusk"* (it uses the
[`blender-room`](../.claude/skills/blender-room/SKILL.md) skill), or run the command yourself:

```bash
# from a description
NO_PUSH=1 scripts/blender/aha3d/room.sh tea "a small Japanese tea room at dusk, tatami, paper screens, a garden outside"
# from a picture
NO_PUSH=1 ROOM_PHOTO=~/Pictures/room.jpg scripts/blender/aha3d/room.sh myroom "keep the green armchair"
```

- `tea` is the room's id: short, new for each room.
- `NO_PUSH=1` only writes the files. **Without it the room is committed and pushed to your `main` branch**, which publishes it
  if your copy deploys from there. Keep it for pictures that are private.
- It takes hours. Run it in tmux. If it stops, run the same command again: finished steps are kept.
- Claude Code runs unattended with its file and shell tools allowed. Use a computer where that is acceptable.
- A picture shows one side of a room. The rest is invented.

## Refine a finished room

```bash
# more rounds of review and repair, a new bake, a review of the bake
NO_PUSH=1 scripts/blender/aha3d/room.sh --refine tea
# the same, starting with what you want better
NO_PUSH=1 scripts/blender/aha3d/room.sh --refine tea "the plants look plastic, and the cushions need real folds"
```

Run it as often as you like: each run goes on from the last scene and writes its own `web_refined<n>` folder, and the scene
before each repair stays beside it. If it is interrupted, the same command continues.

## Look at it

Look at the result with `npm run dev`: it is in the gallery under Rooms. `play.html#t=<id>-room&cook=0` opens the walk page.

| Setting | Default | |
| --- | --- | --- |
| `ROOM_MODEL`, `ROOM_EFFORT` | `opus`, `high` | The Claude model and how hard it thinks |
| `ROOM_ROUNDS` | 5 | Most rounds of review and repair |
| `BAKE_ROUNDS` | 2 | Most repairs after the bake |
| `ROOM_HOUR` | day | 19 to 24 for a room that opens in the evening |
| `BAKE_DENSITY` | 400 | Texture pixels per metre |
| `BAKE_SAMPLES` | 400 | Light samples; fewer is faster and noisier |
| `BAKE_PARTS` | 4 | Pieces a bake is cut into; more pieces need less memory each |
| `BAKE_JOBS` | 6 | Most Blender processes at once; each can need 10 GB of RAM, and fewer start when less is free |

## What happens

1. **Picture and camera.** The picture is made or copied, and AHA-3D finds where it was taken from.
2. **Modelling.** Claude builds every object as real geometry by [MODELLING.md](../scripts/blender/aha3d/MODELLING.md).
3. **Review.** A second Claude session looks at every object from close by and lists what looks fake. The first one repairs it.
   This repeats until the room passes or the rounds run out.
4. **Light.** Cycles computes the light twice, by day and by night, and stores it in each object's textures. That is why a room looks
   like a render and still runs in a browser. The sun is fixed in those textures, so a room offers Day, Sunset, Dusk and Night, not
   a free slider.
5. **Review of the bake.** A new session compares the baked room with the scene, by day and by night, and names the objects that
   baking spoiled. They are repaired and only they are baked again.
6. **Publishing.** The files are compressed and the room gets a thumbnail, a tour and a place in the gallery.

## Make it better by hand

One run gives a good first version, and `--refine` repeats the rounds. To work on single objects yourself: the scene is
`runs/<id>/finish/authored.blend` in the AHA-3D folder; ask Claude Code to improve a copy of it, or open it in Blender. Then, with
`T=scripts/blender/aha3d` and `F=<aha-3d>/runs/<id>/finish`:

```bash
# every object alone, close up (the best way to find what looks fake)
blender -b $F/authored.blend --python $T/closeups.py -- closeups
# what cannot be true: hidden lights, floating things, things that pass through each other
blender -b $F/authored.blend --python $T/physical.py
# the views in shots.json, by day and by night
blender -b $F/authored.blend --python $T/shots.py -- $F/shots.json shots
# tinted glass and water that would bake black
blender -b $F/authored.blend --python $T/fix_glass.py -- $F/fixed.blend
# a small trial of the parts that go wrong most, before hours of baking
$T/bake_test.sh $F/authored.blend trial '(?i)glass|bulb|shade|flame|candle|curtain|plant'
# after a full bake: only some objects again, in the same folder
BAKE_ONLY='(?i)tumbler|vase' $T/bake_room.sh $F/authored.blend $F/../web
# review and repair a baked room
$T/review_bake.sh $F/.. $F/review.png $F/../web
# the full bake, then the studio
$T/bake_room.sh $F/authored.blend $F/../web
NO_PUSH=1 $T/publish_room.sh <id> $F/../web/room.glb $F/review.png $F/../prompt.txt
```

`shots.json` lists the views as `[{"name", "position", "target", "fov"}]`, in metres with Z up; the first twelve become the room's tour.

## When something looks wrong

| You see | Cause and remedy |
| --- | --- |
| Black glass or water | Transparent mixed with a surface. Run `fix_glass.py` and bake again |
| The page needs too much memory, or a large hall loads slowly | `shrink_textures.py RULES.json room.glb` cuts textures to the size a visitor can see; stay under about 3 GB on the graphics card |
| Bricks, tiles or mouldings that bake black | They have no backs and their normals point into the wall. The bake turns such parts round and prints `BAKE: turned`; if one is missed, recalculate its normals in Blender |
| Tumblers or bottles that look like metal, or are missing | Give their material the property `glass` (MODELLING.md) and bake again |
| Dark specks on pleated, turned or hanging things | Their texture was cut into tiny pieces. Give them a flat UV layout of their own; the bake uses it |
| A thin dark line across a rug or cloth | Its hem was unwrapped over its own pattern. `mend_textures.py '^rug' room.glb` repaints such places; name only the objects that show it |
| Blurred small print or weave | Give the object the custom property `bake_px` (1024, 2048 or 4096) |
| A lamp that stays dark at night, or night that looks like day | The light, the World or the glowing material has no `night` property |
| Only the night is wrong | Correct the scene and save it as `source.blend` in the old bake's folder, then `NIGHT_OF=old bake_room.sh new` bakes the night alone. Only for changes of light: moved or new objects need a full bake |
| A hard line of light across the ceiling | An invisible area light in mid-room. Remove it; use windows and lamps |
| Blender disappears, or the computer runs out of memory | Too many processes. Close other Blender windows and run the same command again with `BAKE_JOBS=1`: it goes on from the last saved batch. For a very large scene also set `BAKE_PARTS=8` from the start |
| The bake stops when you close the terminal | Start it with `systemd-run --user` or in tmux |

Everything the rooms so far have taught is in [MODELLING.md](../scripts/blender/aha3d/MODELLING.md). Add to it when a room teaches
something new.
