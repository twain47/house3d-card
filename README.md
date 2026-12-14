# House 3D Card

A Home Assistant dashboard card that shows your house as an exploded 3D model, floor by floor, with live lights and temperatures. Rooms are coloured by a mode:

- **Illumination**: a predicted light level, from where each light is and how bright it is set. Clicking a room or a light pin lets you switch and dim it.
- **Temperature**: every room's temperature, measured where there is a sensor and estimated for the rest from a simple heat model of the house, with a whole-house average.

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
mode: illumination                    # optional initial mode: illumination | temperature | none
outside: weather.home                 # optional: outside temperature entity (default: from house.json)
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

### Temperature sensors

```yaml
outside: weather.home          # a weather.* entity (its temperature attribute) or a temperature sensor
sensors:
  - {entity: sensor.hall_temperature, floor: ground, x: 4.0, y: 5.5}   # the room is the one x, y falls in
thermal:                       # optional: override any heat-loss figure (W/m2K)
  wall_external: 1.5
```

Mark rooms with no heating (a loft, a cellar, a garage) with `heated: false` on the room. Stairwell voids are unheated already.

Better: list each room's heating, and the estimate follows where the heat actually goes. Once any room has a `heating:` list, rooms without one count as unheated.

```yaml
rooms:
  - key: living
    ...
    heating:
      - {type: panel, panels: 22, width: 1.2, height: 0.6}   # panel radiator: type 10, 11, 21, 22 or 33, size in metres
      - {type: underfloor}                                     # wet underfloor heating (area: default the whole room)
      - {watts: 500}                                           # anything else, full-on output
      - {type: panel, width: 1.0, level: 0.25}                 # level: 0 = off, 0.25 = TRV turned well down
      - {type: panel, width: 1.2, wall: h, at: 0, from: 1.4}   # placed like a window: drawn on that wall
thermal:
  flow_temperature: 60    # boiler flow (C); radiators are derated from their delta-T 50 rating
```

A panel with `wall`, `at` and `from` is drawn in the model, standing just off that wall on the room's side, 0.15 m off the floor (`off_floor` to change), grey when its `level` is 0.

If air moves between two rooms through something the plan doesn't show (a hall open up the stairwell, a hatch), add it:

```yaml
air_paths:
  - {rooms: [hall, stairwell], area: 1.6}    # m2 of opening, at the `open` U-value
```

Radiator outputs come from typical catalogue figures per metre (approximate), derated to the flow temperature; underfloor heating counts 70 W/m² (`w_per_m2` to change it). The card then fits one factor, the share of the time the heating is on, and shows it.

The `thermal` defaults are rough figures for a UK house: `wall_external` 1.5 (solid brick is nearer 2, a filled cavity 0.5), `wall_earth` 0.5 (walls of a floor below ground), `window` 2.8 (single glazing about 5), `door_external` 3, `roof` 0.3 (an insulated loft), `floor_ground` 0.7, `floor_exposed` 0.5, `wall_internal` 2, `floor_internal` 1.5, `door` 10 (an internal door that is open some of the time), `open` 30 (archways, banisters and stairwells, where air moves freely), `air_changes` 0.5 per hour, and `ground_temperature` 10 °C.

![Temperature mode](docs/temperature.png)

## The temperature model

The builder turns the house into a heat network. Each room (and stairwell void) is a node, linked to its neighbours, the outside and the ground by a conductance in W/K. That conductance comes from shared wall, floor and ceiling areas, doors and openings, windows, the roof and draughts, using the U-values above.

The card holds each room with a sensor at its reading (the mean, if it has several), the outside at the outside temperature and the ground at `ground_temperature`. It then solves for the steady state. Heating is each room's full-on emitter output times one fitted factor (the share of the time the heating is on), or without `heating:` lists one rate per square metre of heated floor; either way the factor is fitted so that the sensed rooms balance as well, and the card shows it. Rooms without a sensor settle where the heat coming in from heating and warmer neighbours matches what they lose. The house average is weighted by room volume.

It is an estimate, not a measurement. It assumes every emitter is on for the same share of the time (thermostatic radiator valves break that), and it ignores sun, people, cooking, thermostats and how fast rooms warm up and cool down, so a room with its radiator off or a sunny window will be off. More sensors, spread across floors and sides of the house, make it better. If the outside temperature is unavailable the card leaves the outside out of the model rather than guessing.

## The illumination model

Each lamp is a point source with a cos^m beam about its aim, plus a uniform inter-reflected term from the room's surface area. Light does not pass through walls. It is meant to show which rooms are lit and roughly how evenly, not to give a calibrated lux figure. Wattage from a smart dimmer's power meter times about 80 lm/W for LED gets you a sensible lumens value.

## Limitations

- Rooms are axis-aligned rectangles. `polys` adds floor area of any shape (it is lit and clickable), but walls are only drawn for rectangle edges and bays.
- Stairs are straight flights rising along y.

## Demo

`demo/index.html` runs the card against the example house with stand-in Home Assistant states. From the repository root run `python3 -m http.server`, then open http://localhost:8000/demo/.

## Licence

MIT. three.js (bundled in `dist/`) is MIT too: see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
