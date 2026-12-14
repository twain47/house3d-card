#!/usr/bin/env python3
"""Build house.json for the house3d card from a house description.

Usage: build_house.py house.yaml [house.json]

The description (YAML, or JSON if the name ends in .json) lists floors, rooms
as rectangles on a plan, doors, windows, stairs and light fittings; see
example/house.yaml and the README.  This script works out the walls (one per
boundary, cut at doors and windows), window panes, stair rails and each
fitting's light points, and writes the compact house.json the card loads.

Plan axes: x = east, y = north (plan "up"), z = up, all in metres.
YAML needs PyYAML (python3-yaml); JSON input needs nothing beyond Python 3.8.
"""
import json
import math
import sys

# Fitting types: beam exponent m (I = I0 cos^m(theta) about the aim; 0 a bare
# globe, 1 a diffuse shade, ~4 a recessed downlight, ~10 a narrow spot), how
# far below the ceiling the light sits (m), default lumens per point, and the
# share of the light that leaves downwards (a globe sends half up).
FITTING_TYPES = {
    "globe":     (0, 0.5, 800, 0.5),
    "pendant":   (1, 0.5, 800, 1.0),
    "ceiling":   (1, 0.1, 800, 1.0),
    "downlight": (4, 0.02, 400, 1.0),
    "spot":      (10, 0.25, 400, 1.0),
    "strip":     (1, 1.55, 160, 1.0),   # under wall cupboards, ~1 m above a worktop
    "none":      (1, 0.0, 0, 1.0),
}
PIN_DROP = 0.5      # light pin position: this far below the ceiling

# Heat-loss figures for the temperature mode.  U-values in W/m2K (rough,
# typical of a UK house; override any of them under `thermal:`), air changes
# per hour for draughts, and the ground temperature under the house in C.
THERMAL_DEFAULTS = {
    "wall_external": 1.5,       # solid brick ~2, filled cavity ~0.5
    "wall_earth": 0.5,          # walls of a floor below ground level
    "window": 2.8,              # double glazing; single ~5
    "door_external": 3.0,
    "roof": 0.3,                # insulated loft
    "floor_ground": 0.7,        # floor on the ground (or over it)
    "floor_exposed": 0.5,       # floor over the open air
    "wall_internal": 2.0,
    "floor_internal": 1.5,      # floor/ceiling between storeys
    "door": 10.0,               # an internal door, open some of the time
    "open": 30.0,               # archways, banisters, stairwells: air moves freely
    "air_changes": 0.5,
    "ground_temperature": 10.0,
    "flow_temperature": 75.0,   # boiler flow temperature (C): radiators give their catalogue rating at 75
}
SPECIAL = ("outside", "ground")
EPS = 1e-3


class HouseError(Exception):
    pass


# ---- loading -----------------------------------------------------------------
def load(path):
    with open(path, encoding="utf-8") as f:
        if path.endswith(".json"):
            return json.load(f)
        try:
            import yaml
        except ImportError:
            raise HouseError("reading YAML needs PyYAML (pip install pyyaml / apt install python3-yaml), "
                             "or give a .json file")
        return yaml.safe_load(f)


def _num(v, what):
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise HouseError(f"{what}: expected a number, got {v!r}")
    return v


def _rect(r, what):
    if not isinstance(r, (list, tuple)) or len(r) != 4:
        raise HouseError(f"{what}: a rect is [x0, y0, x1, y1], got {r!r}")
    x0, y0, x1, y1 = (_num(v, what) for v in r)
    if x1 <= x0 or y1 <= y0:
        raise HouseError(f"{what}: rect {r} needs x0 < x1 and y0 < y1")
    return (x0, y0, x1, y1)


class House:
    def __init__(self, d):
        if not isinstance(d, dict):
            raise HouseError("the description must be a mapping")
        self.wall_t = d.get("wall_thickness", 0.15)
        self.slab_t = d.get("slab_thickness", 0.2)
        self.door_h = d.get("door_height", 2.0)
        self.opening_h = d.get("opening_height", 2.3)
        self.banister_h = d.get("banister_height", 0.9)

        self.floors = {}
        for i, f in enumerate(d.get("floors") or []):
            key = f.get("key") or f"floor{i}"
            if key in self.floors:
                raise HouseError(f"floor {key!r} listed twice")
            self.floors[key] = {"key": key, "name": f.get("name", key),
                                "base": _num(f.get("base", 0), f"floor {key} base"),
                                "storey": _num(f.get("storey", 2.5), f"floor {key} storey")}
        if not self.floors:
            raise HouseError("no floors")

        self.stairs = []
        for i, s in enumerate(d.get("stairs") or []):
            what = f"stairs[{i}]"
            fl = self._floor(s.get("floor"), what)
            x0, x1, y0, y1 = (_num(s.get(k), f"{what}.{k}") for k in ("x0", "x1", "y0", "y1"))
            rise = s.get("rise")
            if rise is None:
                above = [f["base"] for f in self.floors.values() if f["base"] > self.floors[fl]["base"]]
                if not above:
                    raise HouseError(f"{what}: no floor above {fl!r}, give rise")
                rise = min(above) - self.floors[fl]["base"]
            self.stairs.append({"key": s.get("key"), "floor": fl, "x0": x0, "x1": x1, "y0": y0, "y1": y1,
                                "rise": rise, "steps": int(s.get("steps", 13)), "rail": bool(s.get("rail", True))})

        self.rooms = []
        for i, r in enumerate(d.get("rooms") or []):
            key = r.get("key") or f"room{i}"
            what = f"room {key}"
            fl = self._floor(r.get("floor"), what)
            rects = [_rect(q, what) for q in r.get("rects") or []]
            if not rects:
                raise HouseError(f"{what}: no rects")
            polys = [[(_num(p[0], what), _num(p[1], what)) for p in poly] for poly in r.get("polys") or []]
            self.rooms.append({"key": key, "name": r.get("name", key), "floor": fl, "rects": rects,
                               "polys": polys, "void": bool(r.get("void", False)),
                               "heated": bool(r.get("heated", not r.get("void", False))),
                               "heating": r.get("heating"),
                               "h": self._ceiling_checked(r.get("ceiling"), fl, what)})
        keys = [r["key"] for r in self.rooms]
        dup = {k for k in keys if keys.count(k) > 1}
        if dup:
            raise HouseError(f"room keys used twice: {sorted(dup)}")
        self.voids = {r["key"] for r in self.rooms if r["void"]}
        self.banisters = {self._pair(p, "banisters") for p in d.get("banisters") or []}
        self.spandrels = {self._pair(p, "under_stairs_walls") for p in d.get("under_stairs_walls") or []}

        self.doors = []
        for i, o in enumerate(d.get("doors") or []):
            what = f"doors[{i}]"
            kind = o.get("kind", "door")
            top = {"door": self.door_h, "opening": self.opening_h, "open": 99}.get(kind)
            if top is None:
                raise HouseError(f"{what}: kind must be door, opening or open, got {kind!r}")
            fl, axis, at, a0, a1 = self._opening(o, what)
            self.doors.append((fl, axis, at, a0, a1, o.get("height", top), kind))

        self.windows = []
        for i, o in enumerate(d.get("windows") or []):
            what = f"windows[{i}]"
            fl, axis, at, a0, a1 = self._opening(o, what)
            self.windows.append((fl, axis, at, a0, a1, _num(o.get("sill", 0.9), what), _num(o.get("head", 2.1), what)))

        self.bays = []
        for i, b in enumerate(d.get("bays") or []):
            what = f"bays[{i}]"
            fl = self._floor(b.get("floor"), what)
            pts = [(_num(p[0], what), _num(p[1], what)) for p in b.get("points") or []]
            if len(pts) < 2:
                raise HouseError(f"{what}: needs at least 2 points")
            self.bays.append({"floor": fl, "points": pts, "sill": b.get("sill", 0.6), "head": b.get("head", 2.1),
                              "height": b.get("height", self.floors[fl]["storey"])})

        self.skylights = []
        for i, s in enumerate(d.get("skylights") or []):
            what = f"skylights[{i}]"
            self.skylights.append((self._floor(s.get("floor"), what), _rect(s.get("rect"), what)))

        self.stair_tops = set()
        for s in self.stairs:       # a flight arrives at y1 on the floor above: no banister across it
            above = [f for f in self.floors.values() if abs(f["base"] - (self.floors[s["floor"]]["base"] + s["rise"])) < EPS]
            if above:
                self.stair_tops.add((above[0]["key"], "h", round(s["y1"], 3)))
        for t in d.get("stair_tops") or []:
            self.stair_tops.add((self._floor(t.get("floor"), "stair_tops"), t.get("wall", "h"), round(t["at"], 3)))

        self.lights = d.get("lights") or []

        self.air_paths = []
        for i, a in enumerate(d.get("air_paths") or []):
            what = f"air_paths[{i}]"
            pair = self._pair(a.get("rooms"), what)
            self.air_paths.append({"rooms": sorted(pair), "area": _num(a.get("area"), f"{what} area")})

        self.outside = d.get("outside")
        self.sensors = []
        for i, s in enumerate(d.get("sensors") or []):
            what = f"sensors[{i}]"
            eid = s.get("entity")
            if not isinstance(eid, str) or "." not in eid:
                raise HouseError(f"{what}: entity must be an entity id, e.g. sensor.hall_temperature")
            fl = self._floor(s.get("floor"), f"{what} ({eid})")
            x, y = _num(s.get("x"), f"{eid} x"), _num(s.get("y"), f"{eid} y")
            room = s.get("room") or self.room_of(fl, x, y)
            if room is None:
                raise HouseError(f"{eid}: ({x}, {y}) is not inside a room on floor {fl!r}")
            self.sensors.append({"entity": eid, "floor": fl, "room": room, "x": x, "y": y})
        t = d.get("thermal") or {}
        unknown = set(t) - set(THERMAL_DEFAULTS)
        if unknown:
            raise HouseError(f"thermal: unknown keys {sorted(unknown)} (known: {', '.join(THERMAL_DEFAULTS)})")
        self.thermal = {**THERMAL_DEFAULTS, **t}

    # -- validation helpers
    def _floor(self, key, what):
        if key not in self.floors:
            raise HouseError(f"{what}: unknown floor {key!r} (floors: {', '.join(self.floors)})")
        return key

    def _pair(self, p, what):
        if not isinstance(p, (list, tuple)) or len(p) != 2:
            raise HouseError(f"{what}: each entry is [room, room], got {p!r}")
        known = {r["key"] for r in self.rooms}
        for k in p:
            if k not in known:
                raise HouseError(f"{what}: unknown room {k!r}")
        return frozenset(p)

    def _opening(self, o, what):
        fl = self._floor(o.get("floor"), what)
        axis = o.get("wall")
        if axis not in ("h", "v"):
            raise HouseError(f"{what}: wall must be h (an east-west wall at y = at) or v (north-south, x = at)")
        at, a0, a1 = (_num(o.get(k), f"{what}.{k}") for k in ("at", "from", "to"))
        if a1 <= a0:
            raise HouseError(f"{what}: needs from < to")
        return fl, axis, at, a0, a1

    def _ceiling_checked(self, c, fl, what):
        try:
            return self._ceiling(c, fl, what)
        except KeyError as e:
            raise HouseError(f"{what}: ceiling {c.get('type')!r} needs {e}")

    def _ceiling(self, c, fl, what):
        """Ceiling height function h(x, y) above the floor."""
        storey = self.floors[fl]["storey"]
        if c is None:
            return lambda x, y: storey
        if isinstance(c, (int, float)) and not isinstance(c, bool):
            return lambda x, y: c
        if not isinstance(c, dict) or "type" not in c:
            raise HouseError(f"{what}: ceiling is a number or a mapping with a type")
        t = c["type"]
        top = c.get("max", storey)
        if t == "attic":
            # Knee walls: `knee` high at both eaves (axis = from / to), rising at
            # `pitch` degrees (default 45) to `max` (default the floor's storey).
            ax, a0, a1 = c.get("axis", "y"), c["from"], c["to"]
            knee, slope = c.get("knee", 1.0), round(math.tan(math.radians(c.get("pitch", 45))), 9)
            pick = (lambda x, y: y) if ax == "y" else (lambda x, y: x)
            return lambda x, y: min(top, knee + slope * min(pick(x, y) - a0, a1 - pick(x, y)))
        if t == "lean_to":
            # Mono-pitch: `high` at from, falling to `low` at to along the axis.
            ax, a0, a1, hi, lo = c.get("axis", "x"), c["from"], c["to"], c["high"], c["low"]
            pick = (lambda x, y: y) if ax == "y" else (lambda x, y: x)
            return lambda x, y: hi - (hi - lo) * (min(max(pick(x, y), min(a0, a1)), max(a0, a1)) - a0) / (a1 - a0)
        if t == "under_stairs":
            # The underside of a flight (by its key): for a cupboard or void under the stairs.
            s = next((s for s in self.stairs if s["key"] == c.get("stairs")), None)
            if s is None:
                raise HouseError(f"{what}: under_stairs needs stairs: <key of a flight>")
            gap = c.get("gap", 0.3)
            return lambda x, y: min(top, max(0.0, s["rise"] * (y - s["y0"]) / (s["y1"] - s["y0"]) - gap))
        raise HouseError(f"{what}: unknown ceiling type {t!r} (attic, lean_to, under_stairs)")

    def ceiling_at(self, floor, x, y):
        for r in self.rooms:
            if r["floor"] == floor and any(x0 <= x <= x1 and y0 <= y <= y1 for x0, y0, x1, y1 in r["rects"]):
                return r["h"](x, y)
        return self.floors[floor]["storey"]

    def room_of(self, floor, x, y):
        for r in self.rooms:
            if r["floor"] == floor and r["key"] not in self.voids and any(
                    x0 <= x <= x1 and y0 <= y <= y1 for x0, y0, x1, y1 in r["rects"]):
                return r["key"]
        return None


# ---- walls -------------------------------------------------------------------
def _linear_pieces(xs, hs, tol=1e-3):
    """Indices where a sampled height profile changes slope (incl. both ends)."""
    keep = [0]
    for i in range(1, len(xs) - 1):
        s0 = (hs[i] - hs[keep[-1]]) / (xs[i] - xs[keep[-1]])
        s1 = (hs[i + 1] - hs[i]) / (xs[i + 1] - xs[i])
        if abs(s0 - s1) > tol:
            keep.append(i)
    keep.append(len(xs) - 1)
    return keep


def _split_openings(h, floor, axis, c, a0, a1):
    """Split a wall run at doors and windows: [(s, e, base, cap, glass)] where
    the wall spans base..min(height, cap), and glass is (sill, head) or None."""
    on = lambda ax, cc, d0, d1: ax == axis and abs(cc - c) < EPS and d0 < a1 and d1 > a0
    cuts = [(max(d0, a0), min(d1, a1), "door", top, None)
            for fl, ax, cc, d0, d1, top, _ in h.doors if fl == floor and on(ax, cc, d0, d1)]
    cuts += [(max(d0, a0), min(d1, a1), "window", head, sill)
             for fl, ax, cc, d0, d1, sill, head in h.windows if fl == floor and on(ax, cc, d0, d1)]
    out, pos = [], a0
    for d0, d1, kind, top, sill in sorted(cuts):
        if d0 > pos:
            out.append((pos, d0, 0.0, None, None))
        out.append((d0, d1, top, None, None))                   # lintel / wall over the head
        if kind == "window":
            out.append((d0, d1, 0.0, sill, (sill, top)))        # wall under the sill, glass above
        pos = d1
    if pos < a1:
        out.append((pos, a1, 0.0, None, None))
    return out


def wall_segments(h, floor, glass):
    """One wall per boundary, no duplicates between neighbouring rooms, none
    between two rects of the same room.  Returns [x0, y0, x1, y1, h0, h1]
    pieces, each with a linear height profile.  Over a door or window a piece
    has a 7th value, its underside; under a window a 7th (0) and 8th, the sill
    it stops at.  Window panes go to `glass` as [x0, y0, x1, y1, sill, head, h0, h1]."""
    lines = {}      # (axis, coord) -> [(a0, a1, room, side, hfn)]
    for r in h.rooms:
        if r["floor"] != floor:
            continue
        for x0, y0, x1, y1 in r["rects"]:
            lines.setdefault(("h", round(y0, 3)), []).append((x0, x1, r["key"], +1, r["h"]))
            lines.setdefault(("h", round(y1, 3)), []).append((x0, x1, r["key"], -1, r["h"]))
            lines.setdefault(("v", round(x0, 3)), []).append((y0, y1, r["key"], +1, r["h"]))
            lines.setdefault(("v", round(x1, 3)), []).append((y0, y1, r["key"], -1, r["h"]))
    wt = h.wall_t
    out = []
    for (axis, c), spans in sorted(lines.items()):
        pt = (lambda a: (a, c)) if axis == "h" else (lambda a: (c, a))
        cuts = sorted({round(v, 3) for s in spans for v in s[:2]})
        runs = []       # contiguous [a0, a1] intervals that need a wall
        for p, q in zip(cuts, cuts[1:]):
            m = (p + q) / 2
            cover = [s for s in spans if s[0] < m < s[1]]
            if not cover:
                continue
            if len({s[3] for s in cover}) == 2 and len({s[2] for s in cover}) == 1:
                continue    # inside a single room
            keys = frozenset(s[2] for s in cover)
            if keys <= h.voids:
                continue
            ban = keys in h.banisters
            if keys in h.spandrels:
                cover = [s for s in cover if s[2] in h.voids]
            if ban and (floor, axis, c) in h.stair_tops:
                continue
            hf = [s[4] for s in cover]
            if runs and abs(runs[-1][1] - p) < 1e-6 and runs[-1][3] == ban:
                runs[-1][1] = q
                runs[-1][2].extend(hf)
            else:
                runs.append([p, q, list(hf), ban])
        for r0, r1, hfs, ban in runs:
            parts = ([(r0, r1, 0.0, h.banister_h, None)] if ban
                     else _split_openings(h, floor, axis, c, r0, r1))
            for s0, s1, base, cap, pane in parts:
                # close the corners at the ends of the run (not at door jambs)
                e0 = s0 - wt / 2 if s0 == r0 else s0
                e1 = s1 + wt / 2 if s1 == r1 else s1
                n = max(2, int(round((e1 - e0) / 0.05)) + 1)
                xs = [e0 + (e1 - e0) * i / (n - 1) for i in range(n)]
                hs = [max(f(*pt(min(max(a, r0), r1))) for f in hfs) for a in xs]
                idx = _linear_pieces(xs, hs)
                for i, j in zip(idx, idx[1:]):
                    (px0, py0), (px1, py1) = pt(xs[i]), pt(xs[j])
                    piece = [round(v, 3) for v in (px0, py0, px1, py1, hs[i], hs[j])]
                    if pane and glass is not None:
                        glass.append(piece[:4] + list(pane) + piece[4:6])
                    out.append(piece + ([base, cap] if cap is not None else [base] if base else []))
    return out


def bay_walls(h, bay, walls, glass):
    """A bay's faces: wall under the sill and over the head, glass between."""
    pts, ht, wt = bay["points"], bay["height"], h.wall_t
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        dx, dy = x1 - x0, y1 - y0
        L = math.hypot(dx, dy)
        ex, ey = dx / L * wt / 2, dy / L * wt / 2      # close the corners
        a = [round(v, 3) for v in (x0 - ex, y0 - ey, x1 + ex, y1 + ey)]
        walls.append(a + [ht, ht, 0.0, bay["sill"]])
        walls.append(a + [ht, ht, bay["head"]])
        glass.append([round(v, 3) for v in (x0, y0, x1, y1)] + [bay["sill"], bay["head"], ht, ht])


# ---- lights ------------------------------------------------------------------
def light_json(h, i, l):
    what = f"lights[{i}]"
    eid = l.get("entity")
    if not isinstance(eid, str) or "." not in eid:
        raise HouseError(f"{what}: entity must be an entity id (light.x, switch.x, or local.x for card-only)")
    fl = h._floor(l.get("floor"), f"{what} ({eid})")
    x, y = _num(l.get("x"), f"{eid} x"), _num(l.get("y"), f"{eid} y")
    kind = l.get("fitting", "pendant")
    if kind not in FITTING_TYPES:
        raise HouseError(f"{eid}: unknown fitting {kind!r} ({', '.join(FITTING_TYPES)})")
    m, drop, lm, down = FITTING_TYPES[kind]
    m, drop, down = l.get("beam", m), l.get("drop", drop), l.get("down", down)
    pts = l.get("points")
    row = l.get("row")
    if row:     # n points evenly spaced (cell centres) from one end of a line to the other
        try:
            (ax, ay), (bx, by), n = row["from"], row["to"], int(row["count"])
        except (KeyError, TypeError, ValueError):
            raise HouseError(f"{eid}: row is {{from: [x, y], to: [x, y], count: n}}")
        pts = (pts or []) + [[round(ax + (bx - ax) * (k + 0.5) / n, 2), round(ay + (by - ay) * (k + 0.5) / n, 2)]
                             for k in range(n)]
    pts = pts or [[x, y]]
    if "lumens" in l:
        lumens = l["lumens"]
    elif "watts" in l:
        lumens = round(l["watts"] * l.get("lm_per_w", 80))
    else:
        lumens = lm * len(pts)

    def point(q):
        out = [q[0], q[1], round(h.ceiling_at(fl, q[0], q[1]) - drop, 2)]
        if len(q) > 2:
            if len(q[2]) != 3:
                raise HouseError(f"{eid}: a point's aim is [ax, ay, az], e.g. [0, 0, -1] straight down")
            out += [round(v, 3) for v in q[2]]
        return out

    z = h.ceiling_at(fl, x, y) - PIN_DROP
    return {"entity": eid, "floor": fl, "room": l.get("room") or h.room_of(fl, x, y),
            "x": x, "y": y, "z": round(z, 2), "name": l.get("name"), "fitting": kind, "m": m, "down": down,
            "lumens": lumens, "note": l.get("note"), "points": [point(q) for q in pts]}


# ---- house.json --------------------------------------------------------------
def house_json(h):
    glass = {f: [] for f in h.floors}
    walls = {f: wall_segments(h, f, glass[f]) for f in h.floors}
    for bay in h.bays:
        bay_walls(h, bay, walls[bay["floor"]], glass[bay["floor"]])

    def skylight(fl, r):
        x0, y0, x1, y1 = r
        return [x0, y0, x1, y1] + [round(h.ceiling_at(fl, x, y), 3)
                                   for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))]

    return {
        "units": "m; plan x = east, y = north, z = up",
        "wallT": h.wall_t, "slabT": h.slab_t,
        "floors": list(h.floors.values()),
        "rooms": [{"key": r["key"], "name": r["name"], "floor": r["floor"],
                   "rects": [list(q) for q in r["rects"]],
                   "polys": [[list(p) for p in poly] for poly in r["polys"]],
                   "ceiling": round(sum(r["h"]((q[0] + q[2]) / 2, (q[1] + q[3]) / 2) for q in r["rects"])
                                    / len(r["rects"]), 2)}
                  for r in h.rooms if r["key"] not in h.voids],
        "stairs": {f: [[s["x0"], s["x1"], s["y0"], s["y1"], s["rise"], s["steps"]]
                       for s in h.stairs if s["floor"] == f] for f in h.floors},
        # banister rails over the treads, x0 side: [x0, y0, x1, y1, z0, z1] (tread line)
        "rails": {f: [[s["x0"], s["y0"], s["x0"], s["y1"], round(s["rise"] / s["steps"], 3), s["rise"]]
                      for s in h.stairs if s["floor"] == f and s["rail"]] for f in h.floors},
        "walls": walls,
        "glass": glass,
        "skylights": {f: [skylight(fl, r) for fl, r in h.skylights if fl == f] for f in h.floors},
        "lights": [light_json(h, i, l) for i, l in enumerate(h.lights)],
        "sensors": h.sensors,
        "outside": h.outside,
        "thermal": thermal_json(h),
        "radiators": radiators_json(h),
    }


# ---- thermal network ---------------------------------------------------------
def _area(r):
    a = sum((x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in r["rects"])
    for poly in r["polys"]:
        a += abs(sum(x0 * y1 - x1 * y0 for (x0, y0), (x1, y1) in zip(poly, poly[1:] + poly[:1]))) / 2
    return a


def _mean_ceiling(r, step=0.25):
    hs = []
    for x0, y0, x1, y1 in r["rects"]:
        nx, ny = max(1, round((x1 - x0) / step)), max(1, round((y1 - y0) / step))
        hs += [r["h"](x0 + (x1 - x0) * (i + 0.5) / nx, y0 + (y1 - y0) * (j + 0.5) / ny)
               for i in range(nx) for j in range(ny)]
    return sum(hs) / len(hs)


def _overlap(ra, rb):
    tot = 0.0
    for ax0, ay0, ax1, ay1 in ra:
        for bx0, by0, bx1, by1 in rb:
            w, d = min(ax1, bx1) - max(ax0, bx0), min(ay1, by1) - max(ay0, by0)
            if w > 0 and d > 0:
                tot += w * d
    return tot


# Panel radiator output at delta-T 50 (the catalogue rating), W per metre of
# length for a 600 mm high panel, by type: 10 = single panel, 11 = single with
# fins, 21 = double with one row of fins, 22 = double with two.  Typical
# catalogue figures; other heights scale as (height / 600 mm) ** 0.85.
PANEL_W_PER_M = {10: 830, 11: 1180, 21: 1530, 22: 1950, 33: 2750}
UNDERFLOOR_W_PER_M2 = 70        # wet underfloor heating, typical design output


def heating_watts(r, area, flow=75.0):
    """A room's full-on heat output (W) from its `heating:` list.  Panel
    radiators are derated from their delta-T 50 rating to the flow temperature
    (mean water 5 C below flow, room at 20 C, exponent 1.3); underfloor
    heating and plain watts are taken as given.  The card fits one factor on
    top: the share of the time the heating is on."""
    derate = max(0.0, (flow - 5 - 20) / 50) ** 1.3
    total = 0.0
    for i, e in enumerate(r["heating"] or []):
        what = f"room {r['key']} heating[{i}]"
        kind = e.get("type", "panel")
        level = _num(e.get("level", 1.0), f"{what} level")     # 0 = off, 0.25 = a TRV turned well down
        before = total
        if "watts" in e:
            total += _num(e["watts"], what)
        elif kind == "panel":
            t = e.get("panels", 22)
            if t not in PANEL_W_PER_M:
                raise HouseError(f"{what}: panels is the radiator type, one of {sorted(PANEL_W_PER_M)}")
            w, ht = _num(e.get("width"), f"{what} width"), _num(e.get("height", 0.6), f"{what} height")
            total += PANEL_W_PER_M[t] * w * (ht / 0.6) ** 0.85 * derate
        elif kind == "underfloor":
            total += _num(e.get("area", area), f"{what} area") * e.get("w_per_m2", UNDERFLOOR_W_PER_M2)
        else:
            raise HouseError(f"{what}: type is panel or underfloor (or give watts)")
        total = before + (total - before) * level
    return total


PANEL_DEPTH = {10: 0.05, 11: 0.07, 21: 0.08, 22: 0.10, 33: 0.16}


def radiators_json(h):
    """Placed panel radiators for drawing: per floor, {room, rect (plan
    footprint, standing just off the wall on the room's side), z0, z1, level}.
    A panel is placed by `wall`, `at` and `from` like a window (it runs from
    `from` for its width); `off_floor` (default 0.15 m) is the gap below it."""
    out = {f: [] for f in h.floors}
    for r in h.rooms:
        for i, e in enumerate(r["heating"] or []):
            if e.get("type", "panel") != "panel" or "wall" not in e:
                continue
            what = f"room {r['key']} heating[{i}]"
            axis, at, a0 = e["wall"], _num(e.get("at"), f"{what} at"), _num(e.get("from"), f"{what} from")
            if axis not in ("h", "v"):
                raise HouseError(f"{what}: wall must be h or v")
            a1 = a0 + _num(e.get("width"), f"{what} width")
            depth, gap = PANEL_DEPTH.get(e.get("panels", 22), 0.1), h.wall_t / 2 + 0.04
            mid = (a0 + a1) / 2
            side = None
            for sgn in (1, -1):         # which side of the wall is this room?
                probe = at + sgn * (gap + 0.05)
                x, y = (mid, probe) if axis == "h" else (probe, mid)
                if h.room_of(r["floor"], x, y) == r["key"]:
                    side = sgn
                    break
            if side is None:
                raise HouseError(f"{what}: wall {axis} at {at} is not a wall of {r['key']}")
            n0, n1 = sorted((at + side * gap, at + side * (gap + depth)))
            rect = [a0, n0, a1, n1] if axis == "h" else [n0, a0, n1, a1]
            z0 = e.get("off_floor", 0.15)
            out[r["floor"]].append({"room": r["key"], "rect": [round(v, 3) for v in rect],
                                    "z0": z0, "z1": round(z0 + e.get("height", 0.6), 3),
                                    "level": e.get("level", 1)})
    return out


def thermal_json(h):
    """Rooms (and stairwell voids) as nodes of a heat network, linked to each
    other, the outside and the ground by conductances G in W/K.  The card
    holds sensed rooms at their readings and solves for the rest."""
    U = h.thermal
    links = {}

    def add(a, b, g):
        if g <= 0 or a == b:
            return
        k = tuple(sorted((a, b), key=lambda n: (n in SPECIAL, n)))
        links[k] = links.get(k, 0.0) + g

    rooms = {r["key"]: r for r in h.rooms}
    info = {}
    emitters = any(r["heating"] for r in h.rooms)
    for r in h.rooms:
        area, ceil = _area(r), _mean_ceiling(r)
        info[r["key"]] = {"key": r["key"], "floor": r["floor"], "area": round(area, 2),
                          "volume": round(area * ceil, 2), "heated": r["heated"]}
        if emitters:
            info[r["key"]]["heat"] = round(heating_watts(r, area, U["flow_temperature"]), 1)
        add(r["key"], "outside", 0.33 * U["air_changes"] * area * ceil)     # draughts

    # walls: the same boundary walk as wall_segments, keeping which side each room is on
    for floor, f in h.floors.items():
        below = f["base"] < -EPS
        lines = {}
        for r in h.rooms:
            if r["floor"] != floor:
                continue
            for x0, y0, x1, y1 in r["rects"]:
                lines.setdefault(("h", round(y0, 3)), []).append((x0, x1, r["key"], +1))
                lines.setdefault(("h", round(y1, 3)), []).append((x0, x1, r["key"], -1))
                lines.setdefault(("v", round(x0, 3)), []).append((y0, y1, r["key"], +1))
                lines.setdefault(("v", round(x1, 3)), []).append((y0, y1, r["key"], -1))
        for (axis, c), spans in lines.items():
            pt = (lambda a: (a, c)) if axis == "h" else (lambda a: (c, a))
            cuts = sorted({round(v, 3) for s in spans for v in s[:2]})
            for p, q in zip(cuts, cuts[1:]):
                m = (p + q) / 2
                cover = [s for s in spans if s[0] < m < s[1]]
                plus = [s[2] for s in cover if s[3] > 0]
                minus = [s[2] for s in cover if s[3] < 0]
                if not cover or (plus and minus and plus[0] == minus[0]):
                    continue
                keys = [k for k in (minus[:1] + plus[:1])]
                hh = sum(min(rooms[k]["h"](*pt(p + (q - p) * (i + 0.5) / 4)) for k in keys) for i in range(4)) / 4
                doors = [(min(d1, q) - max(d0, p), top, kind) for fl, ax, cc, d0, d1, top, kind in h.doors
                         if fl == floor and ax == axis and abs(cc - c) < EPS and d0 < q and d1 > p]
                wins = [(min(d1, q) - max(d0, p)) * max(0.0, min(head, hh) - sill)
                        for fl, ax, cc, d0, d1, sill, head in h.windows
                        if fl == floor and ax == axis and abs(cc - c) < EPS and d0 < q and d1 > p]
                open_a = sum(w * hh for w, _, kind in doors if kind == "open")
                door_a = sum(w * min(top, hh) for w, top, kind in doors if kind != "open")
                win_a = sum(wins)
                wall_a = max(0.0, (q - p) * hh - open_a - door_a - win_a)
                if len(keys) == 2:
                    a, b = keys
                    if frozenset(keys) in h.banisters:
                        add(a, b, (q - p) * hh * U["open"])
                    else:
                        add(a, b, wall_a * U["wall_internal"] + win_a * U["window"] + open_a * U["open"]
                            + sum(w * min(top, hh) * U["open" if kind == "opening" else "door"]
                                  for w, top, kind in doors if kind != "open"))
                elif below:
                    add(keys[0], "ground", (q - p) * hh * U["wall_earth"])
                else:   # an "open" gap on an outside wall leads into a bay: no loss there
                    add(keys[0], "outside", wall_a * U["wall_external"] + win_a * U["window"]
                        + door_a * U["door_external"])

    # floors and ceilings: rooms that overlap in plan on neighbouring storeys
    order = sorted(h.floors, key=lambda k: h.floors[k]["base"])
    for i, floor in enumerate(order):
        here = [r for r in h.rooms if r["floor"] == floor]
        above = [r for r in h.rooms if r["floor"] == order[i + 1]] if i + 1 < len(order) else []
        under = [r for r in h.rooms if r["floor"] == order[i - 1]] if i > 0 else []
        base = h.floors[floor]["base"]
        for r in here:
            top_left, bottom_left = _area(r), _area(r)
            for s in above:
                o = _overlap(r["rects"], s["rects"])
                if o > 0:
                    void = s["key"] in h.voids      # open upwards into a stairwell; a void's own top is a ceiling
                    add(r["key"], s["key"], o * U["open" if void else "floor_internal"])
                    top_left -= o
            for s in under:
                bottom_left -= _overlap(r["rects"], s["rects"])
            add(r["key"], "outside", max(0.0, top_left) * U["roof"])
            if r["key"] not in h.voids:
                add(r["key"], "ground" if base < EPS else "outside",
                    max(0.0, bottom_left) * U["floor_ground" if base < EPS else "floor_exposed"])

    for i, a in enumerate(h.air_paths):       # openings the plan doesn't show, e.g. a hall open up the stairwell
        add(a["rooms"][0], a["rooms"][1], a["area"] * U["open"])

    for fl, (x0, y0, x1, y1) in h.skylights:
        key = h.room_of(fl, (x0 + x1) / 2, (y0 + y1) / 2)
        if key:
            add(key, "outside", (x1 - x0) * (y1 - y0) * (U["window"] - U["roof"]))

    for bay in h.bays:
        key = next((r["key"] for r in h.rooms if r["floor"] == bay["floor"]
                    and any(tuple(bay["points"][0]) in [tuple(p) for p in poly] for poly in r["polys"])), None)
        if key is None:
            continue
        for (x0, y0), (x1, y1) in zip(bay["points"], bay["points"][1:]):
            L = math.hypot(x1 - x0, y1 - y0)
            glass = L * (bay["head"] - bay["sill"])
            add(key, "outside", glass * U["window"] + (L * bay["height"] - glass) * U["wall_external"])

    return {"nodes": list(info.values()),
            "emitters": emitters,
            "links": [[a, b, round(g, 2)] for (a, b), g in sorted(links.items())],
            "ground": U["ground_temperature"]}


def main(argv):
    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        return 0 if len(argv) >= 2 else 2
    src = argv[1]
    dst = argv[2] if len(argv) > 2 else "house.json"
    try:
        model = house_json(House(load(src)))
    except KeyError as e:
        print(f"{src}: missing required key {e}", file=sys.stderr)
        return 1
    except HouseError as e:
        print(f"{src}: {e}", file=sys.stderr)
        return 1
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(model, f, separators=(",", ":"))
    n = sum(len(v) for v in model["walls"].values())
    print(f"{dst}: {len(model['floors'])} floors, {len(model['rooms'])} rooms, {n} wall pieces, "
          f"{len(model['lights'])} lights")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
