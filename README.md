# House 3D Card

A Home Assistant dashboard card that shows your house as an exploded 3D model, floor by floor, with live lights. Rooms are coloured by a predicted light level worked out from where each light is and how bright it is set, and clicking a room or a light pin lets you switch and dim it.

![Example house](docs/screenshot.png)

The house is a simple model you describe in a YAML file: floors, rooms as rectangles on a plan, doors, windows, stairs and light fittings. A small Python script turns that into the `house.json` the card loads.

## Install

### HACS

1. HACS → three-dot menu → Custom repositories → add `https://github.com/twain47/house3d-card`, type **Dashboard**.
2. Install **House 3D Card**, then reload the browser.

HACS normally adds the dashboard resource itself. If the card isn't found, add a resource for `/hacsfiles/house3d-card/house3d-card.js` (JavaScript module).

### Manual

Copy the three files in `dist/` to `/config/www/house3d/` and add a dashboard resource (Settings → Dashboards → three-dot menu → Resources): URL `/local/house3d/house3d-card.js`, type **JavaScript module**.

## Describe your house

1. Copy `example/house.yaml` and edit it (see the reference below and the comments in the example).
2. Build it: `python3 tools/build_house.py house.yaml house.json` (needs PyYAML for YAML input: `pip install pyyaml` or `apt install python3-yaml`; a `.json` description needs nothing extra).
3. Put `house.json` in `/config/www/house3d/house.json`.

To try the card first, copy `example/house.json` there.

## Card configuration

```yaml
type: custom:house3d-card
title: House                          # optional
model: /local/house3d/house.json      # optional, this is the default
height: 85vh                          # optional
mode: illumination                    # optional initial mode: illumination | none
lumens: 800                           # optional: override every fitting's output
lights:                               # optional per-light overrides
  light.kitchen: { lumens: 1600 }
```

The panel has the view controls: explode distance, wall height and opacity, which floors to show, and preset 3D, top and front views. These settings are kept per browser.

## House description reference

All measurements are in metres on a plan where **x runs east** (left to right), **y runs north** (up the page) and z is up. Put the front of the house along y = 0.

| Key | What it is |
|---|---|
| `wall_thickness`, `slab_thickness` | Defaults 0.15 and 0.2. |
| `door_height`, `opening_height`, `banister_height` | Defaults 2.0, 2.3 and 0.9. |
| `floors` | Bottom to top: `key`, `name`, `base` (floor level), `storey` (ceiling height). |
| `rooms` | `key`, `name`, `floor`, `rects` (list of `[x0, y0, x1, y1]`), optional `ceiling`, `void`, `polys`. |
| `stairs` | `key`, `floor` (where the flight starts), `x0`, `x1`, `y0`, `y1`, `steps`, optional `rise` (default: up to the next floor) and `rail` (default true; drawn on the x0 side). A flight rises from y0 to y1. |
| `banisters` | Pairs of rooms, `[landing, stairwell]`, separated by a banister instead of a wall. No banister is drawn across the top of a flight. |
| `under_stairs_walls` | Pairs `[room, void]` where the wall between them follows the underside of the stairs. |
| `doors` | `floor`, `wall`, `at`, `from`, `to`, optional `kind` (`door`, `opening` for an archway, `open` for no wall at all) and `height`. |
| `windows` | `floor`, `wall`, `at`, `from`, `to`, `sill`, `head`. |
| `bays` | Glazed bay faces: `floor`, `points` (the bay outline, as a path), `sill`, `head`. Add the bay floor area to the room as a `polys` entry and remove the straight wall across it with an `open` door. |
| `skylights` | `floor`, `rect`. They sit in the ceiling or roof slope. |
| `lights` | See below. |

**Walls** are worked out from the room rectangles: every rectangle edge gets a wall unless the same room is on both sides, so a wall between two rooms is drawn once. A **door or window** is placed on a wall line: `wall: h` is an east-west wall at y = `at`, `wall: v` a north-south wall at x = `at`, and `from`/`to` run along it.

**Ceilings** default to the floor's storey height. A room's `ceiling` can be a number, or:

- `{type: attic, axis: y, from: 0, to: 6, knee: 1.0, pitch: 45}`: a pitched roof, `knee` high at both eaves and rising at `pitch` degrees to the storey height (ridge along x when the axis is y).
- `{type: lean_to, axis: x, from: 1, to: 6, high: 3.3, low: 2.4}`: a single slope from `high` to `low`.
- `{type: under_stairs, stairs: <flight key>}`: the underside of a flight, for a cupboard under the stairs.

A **void** room (`void: true`) is a hole in the floor, such as a stairwell.

### Lights

```yaml
- entity: light.kitchen        # light.* (dimmable), switch.*, or local.* for a fitting HA doesn't control
  floor: ground
  x: 6.25                      # where the light's pin goes
  y: 3.0
  fitting: downlight           # globe, pendant, ceiling, downlight, spot, strip, none
  points: [[5.4, 1.5], [7.1, 1.5], [5.4, 4.5], [7.1, 4.5]]   # each lamp (default: x, y)
  lumens: 1600                 # or watts: 18 (x lm_per_w, default 80), or the fitting default per lamp
  note: 4 downlights           # optional, shown when the light is selected
```

- `row: {from: [x, y], to: [x, y], count: n}` adds n evenly spaced lamps, for an LED strip or a line of downlights.
- A point can carry an aim, `[x, y, [ax, ay, az]]`, for angled spots (the default is straight down, `[0, 0, -1]`).
- `beam`, `drop` and `down` override the fitting type's beam spread, distance below the ceiling and share of light going down.
- `name` gives a `local.*` fitting a display name.

The room a light belongs to is the one its x, y falls in. Set `room:` to override that.

## The illumination model

Each lamp is a point source with a cos^m beam about its aim, plus a uniform inter-reflected term from the room's surface area. Light does not pass through walls. It is meant to show which rooms are lit and roughly how evenly, not to give a calibrated lux figure. Wattage from a smart dimmer's power meter times about 80 lm/W for LED gets you a sensible lumens value.

## Limitations

- Rooms are axis-aligned rectangles. `polys` adds floor area of any shape (it is lit and clickable), but walls are only drawn for rectangle edges and bays.
- Stairs are straight flights rising along y.

## Demo

`demo/index.html` runs the card against the example house with stand-in Home Assistant states. From the repository root run `python3 -m http.server`, then open http://localhost:8000/demo/.

## Licence

MIT. three.js (bundled in `dist/`) is MIT too: see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
