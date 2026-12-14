/*
 * house3d-card: an exploded 3D view of the house for Home Assistant.
 * https://github.com/twain47/house3d-card  (MIT)
 *
 * Geometry comes from house.json (written by tools/build_house.py from a
 * house description).  Rooms are coloured by a "mode"; the first mode is
 * Illumination, a predicted floor-level light map from each light's position
 * and brightness.
 *
 *   type: custom:house3d-card
 *   title: House                 # optional
 *   model: /local/house3d/house.json   # optional (this is the default: /config/www/house3d/house.json)
 *   height: 85vh                 # optional
 *   mode: illumination           # optional initial mode (illumination | temperature | none)
 *   outside: weather.home        # optional: outside temperature entity (default: house.json)
 *   lumens: 800                  # optional: override every fitting's output (default: house.json)
 *   lights:                      # optional per-light overrides (light.* or switch.*)
 *     light.kitchen: { lumens: 1600 }
 */
import * as THREE from './three.module.min.js';
import { OrbitControls } from './OrbitControls.js';

const VERSION = '0.10.0';
const DEFAULT_MODEL = '/local/house3d/house.json';
const PPM = 20;             // heatmap pixels per metre
const PIN_H = 1.2;          // pin head height above the floor (m)

// ---- modes ---------------------------------------------------------------------
// A mode turns a room into a colour function f(x, y) -> [r, g, b] (plan metres).

const LUX_STOPS = [          // lux -> colour (cool slate when dark, warm when lit)
  [0, '#5d6577'], [3, '#7a6390'], [10, '#c0587a'], [25, '#ec7a3c'],
  [50, '#f7b23b'], [100, '#fde37c'], [200, '#fff8de'],
];
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));   // sRGB bytes, no colour management
const LUX_RGB = LUX_STOPS.map(([v, c]) => [v, hexRgb(c)]);

function luxColour(e) {
  if (e <= 0) return LUX_RGB[0][1];
  for (let i = 1; i < LUX_RGB.length; i++) {
    const [v1, c1] = LUX_RGB[i];
    if (e < v1) {
      const [v0, c0] = LUX_RGB[i - 1];
      const t = (e - v0) / (v1 - v0);
      return [0, 1, 2].map((k) => c0[k] + (c1[k] - c0[k]) * t);
    }
  }
  return LUX_RGB[LUX_RGB.length - 1][1];
}

// Temperature (deg C) -> colour: blue when cold, red when warm.
const TEMP_STOPS = [
  [10, '#3b4cc0'], [14, '#7b9ff9'], [17, '#c0d4f5'], [19, '#f2cbb7'], [21, '#ee8468'], [24, '#b40426'],
];
const TEMP_RGB = TEMP_STOPS.map(([v, c]) => [v, hexRgb(c)]);
const NO_DATA = [190, 190, 190];

function tempColour(t) {
  if (!Number.isFinite(t)) return NO_DATA;
  if (t <= TEMP_RGB[0][0]) return TEMP_RGB[0][1];
  for (let i = 1; i < TEMP_RGB.length; i++) {
    const [v1, c1] = TEMP_RGB[i];
    if (t < v1) {
      const [v0, c0] = TEMP_RGB[i - 1];
      const k = (t - v0) / (v1 - v0);
      return [0, 1, 2].map((n) => c0[n] + (c1[n] - c0[n]) * k);
    }
  }
  return TEMP_RGB[TEMP_RGB.length - 1][1];
}

// Steady-state heat network (house.json "thermal": nodes, links [a, b, W/K]).
// Rooms with a sensor are held at their reading, the outside at the outside
// temperature and the ground at a fixed temperature; every other room settles
// where the heat flowing in balances the heat flowing out.  Heating is each
// room's rated emitter output ("heat", W) times one factor, or (with no
// emitters listed) one rate per square metre of heated floor; either way the
// factor is fitted so the sensed rooms balance too (least squares).
// Returns { temps: {key: degC}, q: W/m2, or the share of the time the heating is on }.
function solveThermal(thermal, fixed, outside) {
  const nodes = thermal.nodes;
  const nb = new Map(nodes.map((n) => [n.key, []]));
  for (const [a, b, g] of thermal.links) {
    if (b === 'outside' && !Number.isFinite(outside)) continue;
    if (!nb.has(a)) continue;
    nb.get(a).push([b, g]);
    if (nb.has(b)) nb.get(b).push([a, g]);
  }
  const free = nodes.filter((n) => !(n.key in fixed));
  const known = Object.values(fixed);
  const start = known.length ? known.reduce((s, v) => s + v, 0) / known.length : 18;
  const run = (src, held, ext) => {
    const T = { ...held };
    for (const n of free) T[n.key] = start;
    for (let it = 0; it < 20000; it++) {
      let delta = 0;
      for (const n of free) {
        let num = src(n), den = 0;
        for (const [j, g] of nb.get(n.key)) { num += g * (j in ext ? ext[j] : T[j]); den += g; }
        if (!den) continue;
        const v = num / den;
        delta = Math.max(delta, Math.abs(v - T[n.key]));
        T[n.key] = v;
      }
      if (delta < 1e-6) break;
    }
    return T;
  };
  const ext = { outside, ground: thermal.ground };
  const zero = Object.fromEntries(Object.keys(fixed).map((k) => [k, 0]));
  const T0 = run(() => 0, fixed, ext);                                     // no heating
  const weight = (n) => (thermal.emitters ? (n.heat || 0) : (n.heated ? n.area : 0));
  const T1 = run(weight, zero, { outside: 0, ground: 0 });   // unit heating, all else 0
  let ab = 0, bb = 0;
  for (const n of nodes) {
    if (!(n.key in fixed)) continue;
    let a = 0, b = weight(n);
    for (const [j, g] of nb.get(n.key)) {
      a += g * (fixed[n.key] - (j in ext ? ext[j] : T0[j]));
      b += g * (j in ext ? 0 : T1[j]);
    }
    ab += a * b; bb += b * b;
  }
  const q = bb > 0 ? Math.max(0, ab / bb) : 0;
  const temps = {};
  for (const n of nodes) temps[n.key] = n.key in fixed ? fixed[n.key] : T0[n.key] + q * T1[n.key];
  return { temps, q };
}

const toC = (v, unit) => (/F/.test(unit || '') ? ((v - 32) * 5) / 9 : v);

const ETA = 0.85;           // fixture efficiency (shade losses)
const RHO = 0.6;            // average surface reflectance

const MODES = {
  illumination: {
    label: 'Illumination',
    note: 'Predicted floor illuminance from each fitting (pendant, downlights, spots) and its dimmer level. Uncalibrated.',
    legend: LUX_STOPS.slice().reverse().map(([v, c]) => [c, v ? `${v} lx` : 'off / dark']),
    // Direct light from each bulb (point source, downward hemisphere) plus a
    // uniform inter-reflected term from the room's surface area; light does
    // not pass through walls.
    prepare(room, card) {
      // Each fitting point is I(theta) = I0 cos^m(theta) about its aim (default
      // straight down) over a hemisphere, so I0 = flux (m + 1) / 2pi, and the
      // floor gets E = I(theta) cos(incidence) / d^2.  "down" is the share of the
      // flux that leaves downwards (a globe shade sends half to the ceiling,
      // which still counts towards the inter-reflected term).
      const lamps = [];
      let total = 0;
      for (const l of card.roomLights(room.key)) {
        const lm = card.lumensOn(l);
        if (lm <= 0) continue;
        total += ETA * lm;
        const pts = l.points || [[l.x, l.y, l.z]];
        const m = l.m ?? 1;
        const down = l.down ?? 1;
        for (const [x, y, z, ax = 0, ay = 0, az = -1] of pts) {
          lamps.push({ x, y, h: Math.max(0.3, z), m, ax, ay, az,
            i: (ETA * down * (lm / pts.length) * (m + 1)) / (2 * Math.PI) });
        }
      }
      const indirect = (total * RHO) / ((1 - RHO) * room.surface);
      return {
        value(x, y) {
          let e = indirect;
          for (const l of lamps) {
            const dx = x - l.x, dy = y - l.y;
            const d = Math.sqrt(dx * dx + dy * dy + l.h * l.h);
            const c = (dx * l.ax + dy * l.ay - l.h * l.az) / d;    // cos(angle off the aim)
            if (c > 0) e += (l.i * c ** l.m * (l.h / d)) / (d * d);
          }
          return e;
        },
        colour: luxColour,
        format: (v) => `${Math.round(v)} lx`,
      };
    },
  },
  temperature: {
    label: 'Temperature',
    note: '',
    legend: (card) => TEMP_STOPS.slice().reverse().map(([v, c]) => [c, card.fmtTemp(v)]).concat([[`rgb(${NO_DATA})`, 'no data']]),
    begin(card) { card._thermal = card.solveTemperature(); },
    prepare(room, card) {
      const v = card._thermal?.temps[room.key];
      const t = Number.isFinite(v) ? v : NaN;
      return { value: () => t, colour: tempColour, format: (x) => card.fmtTemp(x) };
    },
    describe(room, card) {
      const th = card._thermal;
      if (!th) return '';
      const v = th.temps[room.key];
      const sensed = th.sensed[room.key];
      return (sensed
        ? `<div>Measured ${card.fmtTemp(v)}</div><div class="note">${sensed.map((e) => card._name(e)).join(', ')}</div>`
        : `<div>Estimated ${card.fmtTemp(v)}</div><div class="note">No sensor: from the rooms around it, the outside and the fitted heating.</div>`)
        + (card._model.thermal.emitters ? `<div class="note">Heating: ${Math.round(card._model.thermal.nodes.find((n) => n.key === room.key)?.heat || 0)} W rated</div>` : '');
    },
    summary(card) {
      const th = card._thermal;
      if (!th) return '';
      if (th.error) return th.error;
      const heat = card._model.thermal.emitters
        ? `Heating on about ${Math.round(th.q * 100)}% of the time (fitted)`
        : `Fitted heating ${Math.round(th.q)} W/m²`;
      return `House average ${card.fmtTemp(th.average)} (by volume). Outside ${card.fmtTemp(th.outside)}. `
        + `${heat}. Rooms without a sensor are an estimate.`;
    },
  },
  none: {
    label: 'Plain',
    note: '',
    legend: [],
    prepare() {
      return { value: () => 0, colour: () => [214, 214, 214], format: null };
    },
  },
};

// ---- geometry helpers (plan x east, y north, z up -> three (x, z, -y)) ---------

const P = (x, y, z) => new THREE.Vector3(x, z, -y);

function pushHexa(pos, nor, v) {
  // v: 8 Vector3, bottom quad 0-3, top quad 4-7 in matching order
  const c = v.reduce((a, b) => a.add(b), new THREE.Vector3()).multiplyScalar(1 / 8);
  for (const q of [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]]) {
    let p = q.map((i) => v[i]);
    const n = new THREE.Vector3().subVectors(p[1], p[0]).cross(new THREE.Vector3().subVectors(p[2], p[0]));
    if (n.lengthSq() < 1e-12) continue;
    n.normalize();
    const fc = p.reduce((a, b) => a.clone().add(b), new THREE.Vector3()).multiplyScalar(0.25);
    if (n.dot(fc.sub(c)) < 0) { p = p.slice().reverse(); n.negate(); }
    for (const t of [[0, 1, 2], [0, 2, 3]]) {
      for (const i of t) { pos.push(p[i].x, p[i].y, p[i].z); nor.push(n.x, n.y, n.z); }
    }
  }
}

function wallGeometry(pieces, thick, hScale) {
  const pos = [], nor = [];
  for (const [x0, y0, x1, y1, h0, h1, base = 0, cap = null] of pieces) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-6) continue;
    const nx = (-(y1 - y0) / len) * thick / 2, ny = ((x1 - x0) / len) * thick / 2;
    // Pieces over a door/window keep their real underside (base) and only show
    // where the scaled wall reaches above it; pieces under a window stop at the
    // sill (cap) whatever the scale.
    let a = Math.min(h0 * hScale, cap ?? Infinity), b = Math.min(h1 * hScale, cap ?? Infinity);
    if (Math.max(a, b) <= base + 0.01) continue;
    a = Math.max(a, base); b = Math.max(b, base);
    pushHexa(pos, nor, [
      P(x0 - nx, y0 - ny, base), P(x0 + nx, y0 + ny, base), P(x1 + nx, y1 + ny, base), P(x1 - nx, y1 - ny, base),
      P(x0 - nx, y0 - ny, a), P(x0 + nx, y0 + ny, a), P(x1 + nx, y1 + ny, b), P(x1 - nx, y1 - ny, b),
    ]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

// Window panes: [x0, y0, x1, y1, sill, head, h0, h1] (h = full wall height),
// cut off by the scaled wall like the wall itself.
function glassGeometry(panes, hScale) {
  const pos = [], nor = [];
  const t = 0.02;
  for (const [x0, y0, x1, y1, sill, head, h0, h1] of panes) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const a = Math.min(head, h0 * hScale), b = Math.min(head, h1 * hScale);
    if (len < 1e-6 || Math.max(a, b) <= sill + 0.01) continue;
    const ta = Math.max(a, sill), tb = Math.max(b, sill);
    const nx = (-(y1 - y0) / len) * t, ny = ((x1 - x0) / len) * t;
    pushHexa(pos, nor, [
      P(x0 - nx, y0 - ny, sill), P(x0 + nx, y0 + ny, sill), P(x1 + nx, y1 + ny, sill), P(x1 - nx, y1 - ny, sill),
      P(x0 - nx, y0 - ny, ta), P(x0 + nx, y0 + ny, ta), P(x1 + nx, y1 + ny, tb), P(x1 - nx, y1 - ny, tb),
    ]);
  }
  return finishGeometry(pos, nor);
}

// Skylights: [x0, y0, x1, y1, z00, z10, z11, z01] at the ceiling (or roof
// slope), scaled with the walls so they sit at the top of whatever is shown.
function skylightGeometry(lights, hScale) {
  const pos = [], nor = [];
  for (const [x0, y0, x1, y1, ...zs] of lights) {
    const z = zs.map((v) => v * hScale);
    const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    pushHexa(pos, nor, [...c.map(([x, y], i) => P(x, y, z[i] - 0.03)), ...c.map(([x, y], i) => P(x, y, z[i]))]);
  }
  return finishGeometry(pos, nor);
}

// Stair flights: [x0, x1, y0, y1, rise, steps], rising from y0 to y1.  Each
// step is a tread block (not solid to the floor) so a flight can pass over a
// stairwell; heights scale with the walls.
function stairGeometry(flights, hScale) {
  const pos = [], nor = [];
  for (const [x0, x1, y0, y1, rise, n] of flights) {
    const dy = (y1 - y0) / n;
    for (let i = 0; i < n; i++) {
      const top = ((i + 1) * rise / n) * hScale, bot = Math.max(0, top - 0.3);
      const a = y0 + i * dy, b = a + dy;
      pushHexa(pos, nor, [
        P(x0, a, bot), P(x1, a, bot), P(x1, b, bot), P(x0, b, bot),
        P(x0, a, top), P(x1, a, top), P(x1, b, top), P(x0, b, top),
      ]);
    }
  }
  return finishGeometry(pos, nor);
}

function finishGeometry(pos, nor) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  return g;
}

const isLocal = (entity) => entity.startsWith('local.');

// Banister rails over a flight: [x0, y0, x1, y1, z0, z1] along the tread line;
// a see-through panel 0.9 m tall standing on it (scaled with the walls).
function railGeometry(rails, hScale) {
  const pos = [], nor = [];
  const t = 0.03, hgt = 0.9;
  for (const [x0, y0, x1, y1, z0, z1] of rails) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < 1e-6) continue;
    const nx = (-(y1 - y0) / len) * t, ny = ((x1 - x0) / len) * t;
    const a = z0 * hScale, b = z1 * hScale, h = hgt * hScale;
    pushHexa(pos, nor, [
      P(x0 - nx, y0 - ny, a), P(x0 + nx, y0 + ny, a), P(x1 + nx, y1 + ny, b), P(x1 - nx, y1 - ny, b),
      P(x0 - nx, y0 - ny, a + h), P(x0 + nx, y0 + ny, a + h), P(x1 + nx, y1 + ny, b + h), P(x1 - nx, y1 - ny, b + h),
    ]);
  }
  return finishGeometry(pos, nor);
}

// ---- polygons (non-rectangular room parts, e.g. a canted bay) ---------------------
function polyBox(poly) {
  const xs = poly.map((p) => p[0]), ys = poly.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
function polyArea(poly) {
  let a = 0;
  poly.forEach(([x0, y0], i) => { const [x1, y1] = poly[(i + 1) % poly.length]; a += x0 * y1 - x1 * y0; });
  return Math.abs(a) / 2;
}
function inPoly(poly, x, y) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---- storage (per-viewer UI prefs; may be unavailable) ---------------------------

function load(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) { return {}; }
}
function save(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* ignore */ }
}

// ---- the card ------------------------------------------------------------------

const STYLE = `
:host { display: block; }
ha-card { overflow: hidden; height: 100%; }
.wrap { display: flex; height: var(--h3d-height, 85vh); min-height: 360px; }
.panel { width: 230px; flex: none; overflow-y: auto; padding: 12px 14px; box-sizing: border-box;
  border-right: 1px solid var(--divider-color, #ddd); font-size: 13px; color: var(--primary-text-color); }
.view { position: relative; flex: 1; min-width: 0; }
canvas { display: block; width: 100%; height: 100%; touch-action: none; }
h2 { font-size: 16px; margin: 0 0 10px; font-weight: 600; }
h3 { font-size: 13px; margin: 14px 0 6px; font-weight: 600; }
label { display: flex; align-items: center; gap: 6px; margin: 3px 0; }
input[type=range] { width: 100%; accent-color: var(--primary-color); }
input[type=checkbox] { accent-color: var(--primary-color); margin: 0; }
select, button { font: inherit; color: inherit; background: var(--card-background-color, #fff);
  border: 1px solid var(--divider-color, #ccc); border-radius: 4px; padding: 2px 6px; }
button { cursor: pointer; }
button.on { border-color: var(--primary-color); color: var(--primary-color); }
.row { display: flex; gap: 4px; flex-wrap: wrap; }
.floor { display: flex; align-items: center; justify-content: space-between; }
.floor button { font-size: 11px; padding: 0 5px; }
.legend div { display: flex; align-items: center; gap: 6px; font-size: 11px; line-height: 15px; }
.legend i { width: 14px; height: 12px; display: inline-block; }
.note { font-size: 11px; color: var(--secondary-text-color); margin-top: 4px; }
.sel { font-size: 12px; }
.sel b { font-size: 13px; }
.sel .light { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin: 3px 0; }
.tip { position: absolute; pointer-events: none; background: rgba(20,20,20,.85); color: #fff;
  font-size: 12px; padding: 3px 7px; border-radius: 4px; white-space: nowrap; display: none; }
.narrow .wrap { flex-direction: column; height: auto; }
.narrow .panel { width: auto; border-right: 0; border-bottom: 1px solid var(--divider-color, #ddd); }
.narrow .view { height: 70vh; flex: none; }
details > summary { cursor: pointer; font-weight: 600; margin-bottom: 6px; }
.err { padding: 16px; color: var(--error-color, #c00); }
`;

class House3dCard extends HTMLElement {
  setConfig(config) {
    this._config = { title: 'House', height: '85vh', lights: {}, ...config };
    this._thermal = null;
    this._prefsKey = `house3d-card:${this._config.title}`;
    this._sim = this._sim || {};      // preview on/off for fittings not in HA
    const p = load(this._prefsKey);
    this._ui = {
      mode: MODES[p.mode] ? p.mode : (MODES[this._config.mode] ? this._config.mode : 'illumination'),
      explode: p.explode ?? 4, walls: p.walls ?? true, wallH: p.wallH ?? 50,
      wallO: p.wallO ?? 100, pins: p.pins ?? true, hidden: p.hidden ?? [],
    };
  }

  getCardSize() { return 12; }

  set hass(hass) {
    const prev = this._hass;
    this._hass = hass;
    if (!this._model) return;
    const changed = this._watch.some((e) => !prev || prev.states[e] !== hass.states[e]);
    if (changed) { this._refreshStates(); }
  }

  connectedCallback() {
    if (!this.shadowRoot) this._build();
    this._ro?.observe(this);
    this._requestRender();
  }

  disconnectedCallback() { this._ro?.disconnect(); }

  // -- data helpers used by modes
  roomLights(key) { return this._model.lights.filter((l) => l.room === key); }

  lumensMax(light) {
    return this._config.lights[light.entity]?.lumens ?? this._config.lumens ?? light.lumens ?? 800;
  }

  lumensOn(light) {
    const st = this._st(light.entity);
    if (!st || st.state !== 'on') return 0;
    const lm = this.lumensMax(light);
    const b = st.attributes.brightness;
    return lm * (b == null ? 1 : b / 255);
  }

  // -- temperature
  _outsideEntity() { return this._config.outside || this._model.outside || null; }

  _readTemp(entity) {
    const st = this._hass?.states[entity];
    if (!st) return NaN;
    if (entity.startsWith('weather.')) {
      return toC(Number(st.attributes.temperature), st.attributes.temperature_unit);
    }
    const v = parseFloat(st.state);
    return Number.isFinite(v) ? toC(v, st.attributes.unit_of_measurement) : NaN;
  }

  solveTemperature() {
    const m = this._model;
    if (!m.thermal || !(m.sensors || []).length) {
      return { temps: {}, sensed: {}, error: 'No temperature sensors in house.json (add sensors: and rebuild).' };
    }
    const byRoom = {};
    for (const s of m.sensors) {
      const v = this._readTemp(s.entity);
      if (Number.isFinite(v)) (byRoom[s.room] = byRoom[s.room] || []).push([s.entity, v]);
    }
    const fixed = {}, sensed = {};
    for (const [room, list] of Object.entries(byRoom)) {
      fixed[room] = list.reduce((a, [, v]) => a + v, 0) / list.length;
      sensed[room] = list.map(([e]) => e);
    }
    if (!Object.keys(fixed).length) return { temps: {}, sensed, error: 'No temperature sensor is reporting.' };
    const oe = this._outsideEntity();
    const outside = oe ? this._readTemp(oe) : NaN;
    const { temps, q } = solveThermal(m.thermal, fixed, outside);
    let tv = 0, vol = 0;
    for (const n of m.thermal.nodes) {
      if (m.rooms.some((r) => r.key === n.key) && Number.isFinite(temps[n.key])) { tv += temps[n.key] * n.volume; vol += n.volume; }
    }
    return { temps, sensed, q, outside, average: vol ? tv / vol : NaN };
  }

  fmtTemp(c) {
    if (!Number.isFinite(c)) return '–';
    const f = this._hass?.config?.unit_system?.temperature === '°F';
    return f ? `${Math.round(c * 9 / 5 + 32)} °F` : `${c.toFixed(1)} °C`;
  }

  // -- setup
  _build() {
    const root = this.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style><ha-card><div class="wrap">
      <div class="panel"></div><div class="view"><canvas></canvas><div class="tip"></div></div>
      </div></ha-card>`;
    this._wrapEl = root.querySelector('.wrap');
    this._wrapEl.style.setProperty('--h3d-height', this._config.height);
    this._panel = root.querySelector('.panel');
    this._view = root.querySelector('.view');
    this._canvas = root.querySelector('canvas');
    this._tip = root.querySelector('.tip');
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(this);
    const url = this._config.model || DEFAULT_MODEL;
    fetch(url, { cache: 'no-cache' })
      .then((r) => {
        if (r.status === 404) {
          throw new Error(`no house model at ${url}. Build a house.json with tools/build_house.py and put it in `
            + `${url.startsWith('/local/') ? `/config/www/${url.slice(7)}` : 'that location'}, or set "model:" in the card config.`);
        }
        if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
        return r.json();
      })
      .then((m) => this._init(m))
      .catch((e) => { this._panel.innerHTML = `<div class="err">house3d: ${e.message}</div>`; });
  }

  _init(model) {
    this._model = model;
    const oe = this._outsideEntity();
    this._watch = [...model.lights.map((l) => l.entity), ...(model.sensors || []).map((s) => s.entity), ...(oe ? [oe] : [])];
    for (const room of model.rooms) {
      room.polys = room.polys || [];
      const area = room.rects.reduce((s, [x0, y0, x1, y1]) => s + (x1 - x0) * (y1 - y0), 0)
        + room.polys.reduce((s, poly) => s + polyArea(poly), 0);
      const perim = room.rects.reduce((s, [x0, y0, x1, y1]) => s + 2 * (x1 - x0 + y1 - y0), 0)
        + room.polys.reduce((s, poly) => s + poly.reduce((t, p, i) => {
          const q = poly[(i + 1) % poly.length];
          return t + Math.hypot(q[0] - p[0], q[1] - p[1]);
        }, 0), 0);
      room.area = area;
      room.surface = 2 * area + perim * room.ceiling;
      room.stats = { avg: 0, max: 0 };
    }

    const r = new THREE.WebGLRenderer({ canvas: this._canvas, antialias: true });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this._renderer = r;
    this._scene = new THREE.Scene();
    this._camera = new THREE.PerspectiveCamera(35, 1, 0.1, 500);
    this._controls = new OrbitControls(this._camera, this._canvas);
    this._controls.addEventListener('change', () => this._requestRender());
    this._controls.maxPolarAngle = Math.PI / 2;

    this._scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8a8a, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(-6, 12, 9);
    this._scene.add(sun);

    this._mats = {
      wall: new THREE.MeshLambertMaterial({ color: 0x9d9d9d }),
      edge: new THREE.LineBasicMaterial({ color: 0x2f2f2f }),
      slab: new THREE.MeshLambertMaterial({ color: 0xc9c9c9 }),
      stick: new THREE.MeshBasicMaterial({ color: 0x555555 }),
      stair: new THREE.MeshLambertMaterial({ color: 0xb59a78 }),
      rail: new THREE.MeshLambertMaterial({ color: 0xb59a78, transparent: true, opacity: 0.55, depthWrite: false }),
      glass: new THREE.MeshLambertMaterial({ color: 0x8fc8ee, transparent: true, opacity: 0.45, depthWrite: false }),
      radiator: new THREE.MeshLambertMaterial({ color: 0xf6f6f2 }),
      radiatorOff: new THREE.MeshLambertMaterial({ color: 0xa8a8a8 }),
      rib: new THREE.LineBasicMaterial({ color: 0xb4b4b0 }),
      sky: new THREE.MeshLambertMaterial({ color: 0x8fc8ee, transparent: true, opacity: 0.6, depthWrite: false,
        side: THREE.DoubleSide }),
    };
    this._pinGeo = new THREE.SphereGeometry(0.17, 20, 14);
    this._stickGeo = new THREE.CylinderGeometry(0.025, 0.025, PIN_H, 6);

    this._floors = model.floors.map((f) => this._buildFloor(f));
    this._applyTheme();
    this._buildPanel();
    this._applyUi();
    this._refreshStates();
    this._setView('3d');
    this._bindPointer();
    this._resize();
  }

  _buildFloor(floor) {
    const m = this._model;
    const group = new THREE.Group();
    group.name = floor.key;
    this._scene.add(group);
    const rooms = m.rooms.filter((r) => r.floor === floor.key);
    // bounding boxes of every rect and polygon on the floor
    const rects = rooms.flatMap((r) => [...r.rects, ...(r.polys || []).map(polyBox)]);
    const pad = m.wallT;
    const bb = {
      x0: Math.min(...rects.map((q) => q[0])) - pad, y0: Math.min(...rects.map((q) => q[1])) - pad,
      x1: Math.max(...rects.map((q) => q[2])) + pad, y1: Math.max(...rects.map((q) => q[3])) + pad,
    };

    const picks = [];
    for (const room of rooms) {
      for (const [x0, y0, x1, y1] of room.rects) {
        const g = new THREE.BoxGeometry(x1 - x0, m.slabT, y1 - y0);
        const mesh = new THREE.Mesh(g, this._mats.slab);
        mesh.position.copy(P((x0 + x1) / 2, (y0 + y1) / 2, -m.slabT / 2));
        mesh.userData.room = room;
        group.add(mesh);
        picks.push(mesh);
      }
      for (const poly of room.polys || []) {
        const shape = new THREE.Shape(poly.map(([x, y]) => new THREE.Vector2(x, y)));
        const g = new THREE.ExtrudeGeometry(shape, { depth: m.slabT, bevelEnabled: false });
        g.rotateX(-Math.PI / 2);         // plan (x, y, z) -> three (x, z, -y)
        const mesh = new THREE.Mesh(g, this._mats.slab);
        mesh.position.y = -m.slabT;
        mesh.userData.room = room;
        group.add(mesh);
        picks.push(mesh);
      }
    }

    group.add(this._radiators(m.radiators?.[floor.key] || []));

    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil((bb.x1 - bb.x0) * PPM);
    canvas.height = Math.ceil((bb.y1 - bb.y0) * PPM);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const w = canvas.width / PPM, h = canvas.height / PPM;
    const heat = new THREE.Mesh(new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
    heat.rotation.x = -Math.PI / 2;
    heat.position.copy(P(bb.x0 + w / 2, bb.y1 - h / 2, 0.012));
    heat.raycast = () => {};
    group.add(heat);

    const pins = new THREE.Group();
    for (const l of m.lights.filter((q) => q.floor === floor.key)) {
      const pin = new THREE.Group();
      const stick = new THREE.Mesh(this._stickGeo, this._mats.stick);
      stick.position.y = PIN_H / 2;
      stick.raycast = () => {};
      const head = new THREE.Mesh(this._pinGeo, new THREE.MeshLambertMaterial({ color: 0x777777 }));
      head.position.y = PIN_H;
      head.userData.light = l;
      pin.add(stick, head);
      pin.position.copy(P(l.x, l.y, 0));
      pins.add(pin);
      l.head = head;
    }
    group.add(pins);

    return { floor, group, rooms, bb, canvas, tex, picks, pins, walls: null, edges: null };
  }

  // Panel radiators: a box standing off the wall, with vertical ribs drawn on
  // both long faces; grey when turned off (level 0).
  _radiators(list) {
    const g = new THREE.Group();
    for (const { rect: [x0, y0, x1, y1], z0, z1, level } of list) {
      const box = new THREE.BoxGeometry(x1 - x0, z1 - z0, y1 - y0);
      const mesh = new THREE.Mesh(box, level > 0 ? this._mats.radiator : this._mats.radiatorOff);
      mesh.position.copy(P((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2));
      mesh.raycast = () => {};
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), this._mats.edge);
      edges.position.copy(mesh.position);
      edges.raycast = () => {};
      const pts = [];
      const alongX = x1 - x0 >= y1 - y0;
      const len = alongX ? x1 - x0 : y1 - y0, n = Math.max(2, Math.round(len / 0.06));
      for (let i = 1; i < n; i++) {
        const a = (alongX ? x0 : y0) + (len * i) / n;
        for (const face of alongX ? [y0 - 0.002, y1 + 0.002] : [x0 - 0.002, x1 + 0.002]) {
          const [x, y] = alongX ? [a, face] : [face, a];
          pts.push(P(x, y, z0 + 0.04), P(x, y, z1 - 0.04));
        }
      }
      const ribs = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(pts), this._mats.rib);
      ribs.raycast = () => {};
      g.add(mesh, edges, ribs);
    }
    return g;
  }

  _rebuildWalls() {
    const { wallH, wallO, walls } = this._ui;
    const a = wallO / 100;
    Object.assign(this._mats.wall, { transparent: a < 1, opacity: a, depthWrite: a >= 1 });
    Object.assign(this._mats.edge, { transparent: a < 1, opacity: Math.min(1, a * 1.3) });
    this._mats.wall.needsUpdate = true;
    this._mats.edge.needsUpdate = true;
    for (const f of this._floors) {
      if (f.walls) {
        f.group.remove(f.walls, f.edges, f.glass, f.sky, f.stairs, f.stairEdges, f.rails);
        for (const o of [f.walls, f.edges, f.glass, f.sky, f.stairs, f.stairEdges, f.rails]) o.geometry.dispose();
      }
      const g = wallGeometry(this._model.walls[f.floor.key] || [], this._model.wallT, wallH / 100);
      f.walls = new THREE.Mesh(g, this._mats.wall);
      f.walls.raycast = () => {};
      f.edges = new THREE.LineSegments(new THREE.EdgesGeometry(g, 20), this._mats.edge);
      f.glass = new THREE.Mesh(glassGeometry(this._model.glass?.[f.floor.key] || [], wallH / 100), this._mats.glass);
      f.sky = new THREE.Mesh(skylightGeometry(this._model.skylights?.[f.floor.key] || [], wallH / 100), this._mats.sky);
      f.glass.raycast = f.sky.raycast = () => {};
      f.glass.renderOrder = f.sky.renderOrder = 2;
      f.walls.visible = f.edges.visible = f.glass.visible = f.sky.visible = walls;
      f.group.add(f.walls, f.edges, f.glass, f.sky);
      const sg = stairGeometry(this._model.stairs?.[f.floor.key] || [], wallH / 100);
      f.stairs = new THREE.Mesh(sg, this._mats.stair);
      f.stairEdges = new THREE.LineSegments(new THREE.EdgesGeometry(sg, 20), this._mats.edge);
      f.stairs.raycast = () => {};
      f.rails = new THREE.Mesh(railGeometry(this._model.rails?.[f.floor.key] || [], wallH / 100), this._mats.rail);
      f.rails.raycast = () => {};
      f.rails.renderOrder = 2;
      f.group.add(f.stairs, f.stairEdges, f.rails);
    }
  }

  _applyTheme() {
    const cs = getComputedStyle(this);
    const bg = (cs.getPropertyValue('--secondary-background-color') || '').trim();
    try { this._scene.background = new THREE.Color(bg || '#f0f0f0'); } catch (e) {
      this._scene.background = new THREE.Color('#f0f0f0');
    }
  }

  // -- state -> visuals
  _refreshStates() {
    if (!this._floors) return;
    const mode = MODES[this._ui.mode];
    mode.begin?.(this);
    for (const f of this._floors) {
      const ctx = f.canvas.getContext('2d');
      const img = ctx.createImageData(f.canvas.width, f.canvas.height);
      const d = img.data;
      for (const room of f.rooms) {
        const fn = mode.prepare(room, this);
        let sum = 0, n = 0, max = 0;
        const parts = [...room.rects.map((r) => [r, null]), ...(room.polys || []).map((q) => [polyBox(q), q])];
        for (const [[x0, y0, x1, y1], poly] of parts) {
          const i0 = Math.max(0, Math.floor((x0 - f.bb.x0) * PPM));
          const i1 = Math.min(f.canvas.width, Math.ceil((x1 - f.bb.x0) * PPM));
          const j0 = Math.max(0, Math.floor((f.bb.y1 - y1) * PPM));
          const j1 = Math.min(f.canvas.height, Math.ceil((f.bb.y1 - y0) * PPM));
          for (let j = j0; j < j1; j++) {
            const y = f.bb.y1 - (j + 0.5) / PPM;
            for (let i = i0; i < i1; i++) {
              const x = f.bb.x0 + (i + 0.5) / PPM;
              if (poly && !inPoly(poly, x, y)) continue;
              const v = fn.value(x, y);
              const c = fn.colour(v);
              const k = (j * f.canvas.width + i) * 4;
              d[k] = c[0]; d[k + 1] = c[1]; d[k + 2] = c[2]; d[k + 3] = 255;
              sum += v; n++; if (v > max) max = v;
            }
          }
        }
        room.stats = { avg: n ? sum / n : 0, max, format: fn.format };
      }
      ctx.putImageData(img, 0, 0);
      // mark each fitting point (shows downlight layouts) when the mode colours by light
      if (this._ui.mode === 'illumination') {
        ctx.lineWidth = 1.5;
        for (const l of this._model.lights.filter((q) => q.floor === f.floor.key)) {
          ctx.strokeStyle = this.lumensOn(l) > 0 ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.35)';
          for (const [x, y] of l.points || []) {
            ctx.beginPath();
            ctx.arc((x - f.bb.x0) * PPM, (f.bb.y1 - y) * PPM, { downlight: 3, strip: 2, spot: 3 }[l.fitting] ?? 5, 0, 2 * Math.PI);
            ctx.stroke();
          }
        }
      }
      // mark the temperature sensors
      if (this._ui.mode === 'temperature') {
        for (const s of (this._model.sensors || []).filter((q) => q.floor === f.floor.key)) {
          const px = (s.x - f.bb.x0) * PPM, py = (f.bb.y1 - s.y) * PPM;
          ctx.fillStyle = Number.isFinite(this._readTemp(s.entity)) ? '#ffffff' : '#9a9a9a';
          ctx.strokeStyle = 'rgba(0,0,0,0.7)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.rect(px - 4, py - 4, 8, 8);
          ctx.fill();
          ctx.stroke();
        }
      }
      f.tex.needsUpdate = true;
    }
    const note = this._panel?.querySelector('.mode-note');
    if (note) note.textContent = mode.summary ? mode.summary(this) : mode.note;
    for (const l of this._model.lights) {
      const lm = this.lumensOn(l);
      const st = this._st(l.entity);
      const mat = l.head.material;
      if (!st || st.state === 'unavailable') mat.color.set(0xbbbbbb);
      else if (lm > 0) {
        const b = (st.attributes.brightness ?? 255) / 255;
        mat.color.set(0xffc23d).lerp(new THREE.Color(0xfff3b0), b);
        mat.emissive = new THREE.Color(0xffa000).multiplyScalar(0.25 + 0.5 * b);
      } else { mat.color.set(0x6d6d6d); mat.emissive = new THREE.Color(0); }
    }
    this._renderSelected();
    this._requestRender();
  }

  _applyUi() {
    const u = this._ui;
    this._rebuildWalls();
    this._floors.forEach((f, i) => {
      f.group.position.y = f.floor.base + i * u.explode;
      f.group.visible = !u.hidden.includes(f.floor.key);
      f.pins.visible = u.pins;
    });
    save(this._prefsKey, u);
    this._requestRender();
  }

  // -- panel
  _buildPanel() {
    const u = this._ui;
    const floors = this._model.floors.slice().reverse();
    this._panel.innerHTML = `
      <h2>${this._config.title}</h2>
      <label>Mode <select data-k="mode">${Object.entries(MODES).map(([k, m]) =>
        `<option value="${k}" ${k === u.mode ? 'selected' : ''}>${m.label}</option>`).join('')}</select></label>
      <div class="legend"></div><div class="note mode-note"></div>
      <h3>View</h3>
      <div class="row"><button data-view="3d">3D</button><button data-view="top">Top</button><button data-view="front">Front</button></div>
      <label style="margin-top:8px">Explode <span class="v-explode"></span></label>
      <input type="range" min="0" max="6" step="0.1" data-k="explode">
      <label><input type="checkbox" data-k="walls"> Walls</label>
      <label>Wall height <span class="v-wallH"></span></label>
      <input type="range" min="5" max="100" step="5" data-k="wallH">
      <label>Wall opacity <span class="v-wallO"></span></label>
      <input type="range" min="10" max="100" step="5" data-k="wallO">
      <label><input type="checkbox" data-k="pins"> Light pins</label>
      <h3>Floors</h3>
      <div class="row" style="margin-bottom:4px"><button data-floors="all">All</button><button data-floors="none">None</button></div>
      ${floors.map((f) => `<div class="floor"><label><input type="checkbox" data-floor="${f.key}"> ${f.name}</label>
        <button data-only="${f.key}">only</button></div>`).join('')}
      <h3>Selected</h3><div class="sel">Click a room or a light.</div>
      <div class="note" style="margin-top:14px">house3d ${VERSION}</div>`;
    const q = (s) => this._panel.querySelector(s);
    const sync = () => {
      for (const el of this._panel.querySelectorAll('[data-k]')) {
        const k = el.dataset.k;
        if (el.type === 'checkbox') el.checked = u[k]; else el.value = u[k];
      }
      for (const el of this._panel.querySelectorAll('[data-floor]')) el.checked = !u.hidden.includes(el.dataset.floor);
      q('.v-explode').textContent = `${Number(u.explode).toFixed(1)} m`;
      q('.v-wallH').textContent = `${u.wallH}%`;
      q('.v-wallO').textContent = `${u.wallO}%`;
      const m = MODES[u.mode];
      const legend = typeof m.legend === 'function' ? m.legend(this) : m.legend;
      q('.legend').innerHTML = legend.map(([c, t]) => `<div><i style="background:${c}"></i>${t}</div>`).join('');
      q('.mode-note').textContent = m.summary ? m.summary(this) : m.note;
    };
    this._panel.addEventListener('input', (ev) => {
      const el = ev.target;
      if (el.dataset.k) {
        const k = el.dataset.k;
        u[k] = el.type === 'checkbox' ? el.checked : (k === 'mode' ? el.value : Number(el.value));
        if (k === 'mode') this._refreshStates();
      } else if (el.dataset.floor) {
        u.hidden = el.checked ? u.hidden.filter((x) => x !== el.dataset.floor) : [...u.hidden, el.dataset.floor];
      } else return;
      sync();
      this._applyUi();
    });
    this._panel.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      const all = this._model.floors.map((f) => f.key);
      if (b.dataset.view) { this._setView(b.dataset.view); return; }
      if (b.dataset.floors) u.hidden = b.dataset.floors === 'all' ? [] : all;
      else if (b.dataset.only) u.hidden = all.filter((k) => k !== b.dataset.only);
      else if (b.dataset.act) { this._act(b.dataset.act, b.dataset.entity); return; }
      else return;
      sync();
      this._applyUi();
    });
    this._panel.addEventListener('change', (ev) => {
      const el = ev.target;
      if (el.dataset.bri) {
        this._hass.callService('light', 'turn_on', { entity_id: el.dataset.bri, brightness_pct: Number(el.value) });
      }
    });
    sync();
  }

  _act(act, entity) {
    if (act !== 'toggle') return;
    if (isLocal(entity)) {          // not in HA: preview only, kept in this card
      this._sim[entity] = !this._sim[entity];
      this._refreshStates();
      return;
    }
    this._hass.callService(entity.split('.')[0], 'toggle', { entity_id: entity });
  }

  // HA state, or a stand-in for fittings HA can't control ("local.*")
  _st(entity) {
    if (!isLocal(entity)) return this._hass?.states[entity];
    const l = this._model?.lights.find((q) => q.entity === entity);
    return { state: this._sim[entity] ? 'on' : 'off', attributes: { friendly_name: l?.name || entity } };
  }

  _name(entity) {
    const n = this._st(entity)?.attributes.friendly_name || entity;
    return n.replace(/ dimmer$/i, '');
  }

  _lightRow(l) {
    const st = this._st(l.entity);
    const on = st?.state === 'on';
    const local = isLocal(l.entity);
    const dimmable = l.entity.startsWith('light.');
    const pct = on ? Math.round(((st.attributes.brightness ?? 255) / 255) * 100) : 0;
    return `<div class="light"><span>${this._name(l.entity)}</span>
      <span>${local ? 'not in HA' : st ? (on ? (dimmable ? `${pct}%` : 'on') : st.state) : 'missing'}</span>
      <button data-act="toggle" data-entity="${l.entity}" class="${on ? 'on' : ''}">${on ? 'Off' : 'On'}</button></div>
      ${local ? '<div class="note">On/Off here is a preview only</div>' : ''}
      ${on && dimmable ? `<input type="range" min="1" max="100" value="${pct}" data-bri="${l.entity}">` : ''}`;
  }

  _renderSelected() {
    const el = this._panel?.querySelector('.sel');
    if (!el || !this._sel) return;
    const act = this.shadowRoot.activeElement;
    if (act && act.type === 'range' && el.contains(act)) return;   // don't yank a slider mid-drag
    const s = this._sel;
    if (s.room) {
      const r = s.room, st = r.stats;
      const floor = this._model.floors.find((f) => f.key === r.floor).name;
      el.innerHTML = `<b>${r.name}</b><div class="note">${floor} floor · ${r.area.toFixed(1)} m²</div>
        ${MODES[this._ui.mode].describe ? MODES[this._ui.mode].describe(r, this)
          : st.format ? `<div>Average ${st.format(st.avg)}, max ${st.format(st.max)}</div>` : ''}
        ${this.roomLights(r.key).map((l) => this._lightRow(l)).join('') || '<div class="note">No lights</div>'}`;
    } else if (s.light) {
      const l = s.light;
      const room = this._model.rooms.find((r) => r.key === l.room);
      const n = (l.points || []).length;
      el.innerHTML = `<b>${this._name(l.entity)}</b><div class="note">${room?.name ?? ''}</div>${this._lightRow(l)}
        <div class="note">${l.fitting ?? 'pendant'}${n > 1 ? ` ×${n}` : ''}, ${this.lumensMax(l)} lm${l.note ? `<br>${l.note}` : ''}</div>`;
    }
  }

  // -- picking
  _bindPointer() {
    const ray = new THREE.Raycaster();
    const v = new THREE.Vector2();
    const pick = (ev) => {
      const rc = this._canvas.getBoundingClientRect();
      v.set(((ev.clientX - rc.left) / rc.width) * 2 - 1, -((ev.clientY - rc.top) / rc.height) * 2 + 1);
      ray.setFromCamera(v, this._camera);
      const objs = this._floors.filter((f) => f.group.visible)
        .flatMap((f) => [...f.picks, ...(this._ui.pins ? f.pins.children.map((p) => p.children[1]) : [])]);
      const hits = ray.intersectObjects(objs, false);
      const pin = hits.find((h) => h.object.userData.light);
      return pin ? { light: pin.object.userData.light } : (hits[0] ? { room: hits[0].object.userData.room } : null);
    };
    let down = null;
    this._canvas.addEventListener('pointerdown', (ev) => { down = [ev.clientX, ev.clientY]; });
    this._canvas.addEventListener('pointerup', (ev) => {
      if (!down || Math.hypot(ev.clientX - down[0], ev.clientY - down[1]) > 5) return;
      this._sel = pick(ev);
      if (!this._sel) this._panel.querySelector('.sel').textContent = 'Click a room or a light.';
      this._renderSelected();
    });
    this._canvas.addEventListener('pointermove', (ev) => {
      if (ev.buttons) { this._tip.style.display = 'none'; return; }
      const h = pick(ev);
      if (!h) { this._tip.style.display = 'none'; this._canvas.style.cursor = ''; return; }
      let t;
      if (h.light) {
        const st = this._st(h.light.entity);
        const on = st?.state === 'on';
        t = `${this._name(h.light.entity)}: ${on ? `${Math.round(((st.attributes.brightness ?? 255) / 255) * 100)}%` : (st?.state ?? 'missing')}`;
      } else {
        const s = h.room.stats;
        t = h.room.name + (s.format ? ` · avg ${s.format(s.avg)}` : '');
      }
      const rc = this._view.getBoundingClientRect();
      Object.assign(this._tip.style, { display: 'block', left: `${ev.clientX - rc.left + 12}px`, top: `${ev.clientY - rc.top + 12}px` });
      this._tip.textContent = t;
      this._canvas.style.cursor = 'pointer';
    });
    this._canvas.addEventListener('pointerleave', () => { this._tip.style.display = 'none'; });
  }

  // -- camera
  _setView(kind) {
    const box = new THREE.Box3();
    for (const f of this._floors) if (f.group.visible) box.expandByObject(f.group);
    if (box.isEmpty()) for (const f of this._floors) box.expandByObject(f.group);
    const c = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3()).length();
    const dist = size / (2 * Math.tan((this._camera.fov * Math.PI) / 360)) * 0.95;
    const dir = { '3d': new THREE.Vector3(-0.5, 1.25, 1), top: new THREE.Vector3(0, 1, 0.001),
      front: new THREE.Vector3(0, 0.12, 1) }[kind].normalize();
    this._camera.position.copy(c).addScaledVector(dir, dist);
    this._controls.target.copy(c);
    this._controls.update();
    this._requestRender();
  }

  _resize() {
    if (!this._renderer) return;
    const narrow = this.clientWidth < 640;
    this.shadowRoot.querySelector('ha-card').classList.toggle('narrow', narrow);
    const w = this._view.clientWidth, h = this._view.clientHeight;
    if (!w || !h) return;
    this._renderer.setSize(w, h, false);
    this._camera.aspect = w / h;
    this._camera.updateProjectionMatrix();
    this._applyTheme();
    this._requestRender();
  }

  _requestRender() {
    if (this._raf || !this._renderer) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this._renderer.render(this._scene, this._camera);
    });
  }

  static getStubConfig() { return { title: 'House' }; }
}

if (!customElements.get('house3d-card')) {
  customElements.define('house3d-card', House3dCard);
  window.customCards = window.customCards || [];
  window.customCards.push({ type: 'house3d-card', name: 'House 3D', description: 'Exploded 3D house with live room colouring' });
}
