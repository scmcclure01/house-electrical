// House document: schema version, factory, migration, validation.
// All lengths are whole inches. All floors share one coordinate origin.

import { pointInPolygon, polygonArea, labelPoint } from './geometry.js';

export const SCHEMA_VERSION = 2;

export const DEVICE_TYPES = ['outlet', 'receptacle240', 'hardwired', 'switch', 'light', 'cable', 'ethernet'];
export const DEVICE_NAMES = {
  outlet: 'Outlet', receptacle240: '240V receptacle', hardwired: 'Hardwired equipment',
  switch: 'Switch', light: 'Light', cable: 'Cable TV drop', ethernet: 'Ethernet drop',
};
export const LIGHT_KINDS = ['ceiling', 'wall', 'recessed', 'fan'];
export const SWITCH_KINDS = ['single', '3way'];
export const LOW_VOLTAGE = new Set(['cable', 'ethernet']);
export const BREAKER_TYPES = { standard: 'Standard', gfci: 'GFCI', afci: 'AFCI', dual: 'Dual function (AFCI + GFCI)' };

// ---------- device numbers ----------
// A device's permanent number is type letter + floor digit + 2-digit sequence: R103 = 3rd outlet on floor 1.
// Its full code adds the breaker it's on: M7-R103 (panel code + first slot). Unassigned devices show just R103.
export const NUM_PREFIX = { outlet: 'R', receptacle240: 'V', hardwired: 'E', switch: 'S', light: 'L', cable: 'TV', ethernet: 'D' };

const floorDigit = (doc, floorId) => doc.floors.find(f => f.id === floorId)?.order ?? 1;
export function parseNum(num) {
  const m = /^([A-Z]+)(\d)(\d{2,})$/.exec(num ?? '');
  return m ? { prefix: m[1], floor: Number(m[2]), seq: Number(m[3]) } : null;
}

export function nextDeviceNum(doc, type, floorId) {
  const prefix = NUM_PREFIX[type], fl = floorDigit(doc, floorId);
  let max = 0;
  for (const d of doc.devices) {
    const p = parseNum(d.num);
    if (p && p.prefix === prefix && p.floor === fl) max = Math.max(max, p.seq);
  }
  return `${prefix}${fl}${String(max + 1).padStart(2, '0')}`;
}

// Renumber every device in a tidy order: by floor and type, then room by room in reading order
// (top-to-bottom, left-to-right), then devices within each room in reading order.
export function renumberDevices(doc) {
  const band = 48; // inches: things within 4 ft vertically count as the same "line"
  const key = d => {
    const room = areaAt(doc, d.floorId, d);
    const rp = room ? labelPoint(room.points) : { x: 1e6, y: 1e6 };
    return [Math.round(rp.y / band), rp.x, room?.id ?? '', Math.round(d.y / band), d.x];
  };
  const keyed = doc.devices.map(d => ({ d, k: key(d) }));
  const cmp = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0; };
  keyed.sort((a, b) => cmp(a.k, b.k));
  const counters = {};
  for (const { d } of keyed) {
    const fl = floorDigit(doc, d.floorId), prefix = NUM_PREFIX[d.type];
    const c = (counters[`${prefix}${fl}`] = (counters[`${prefix}${fl}`] ?? 0) + 1);
    d.num = `${prefix}${fl}${String(c).padStart(2, '0')}`;
  }
}

// "M7" — panel code + first slot.
export function breakerCode(doc, b) {
  const panel = doc.panels.find(p => p.id === b.panelId);
  return `${panel?.code ?? '?'}${b.position}`;
}

// "M7-R103", or "R103" when not on a breaker.
export function deviceCode(doc, d) {
  const b = d.breakerId && doc.breakers.find(x => x.id === d.breakerId);
  return b ? `${breakerCode(doc, b)}-${d.num}` : d.num;
}

// ---------- panels & breakers: defaults ----------
export function normalizePanel(p, doc) {
  p.code ??= nextPanelCode(doc, p.name);
  p.location ??= '';
  p.notes ??= '';
  p.brand ??= '';
  p.model ??= '';
  p.mainAmps ??= null;
  p.busAmps ??= null;
  p.fedFromBreakerId ??= null;
  return p;
}

export function normalizeBreaker(b) {
  b.type ??= 'standard';
  b.model ??= '';
  b.label ??= '';
  b.notes ??= '';
  return b;
}

// A short unique panel code from its name: Main → M, Sub → S, a second "Sub…" → S2.
export function nextPanelCode(doc, name) {
  const used = new Set(doc.panels.map(p => p.code).filter(Boolean));
  const base = (name.match(/[A-Za-z]/)?.[0] ?? 'P').toUpperCase();
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) if (!used.has(`${base}${i}`)) return `${base}${i}`;
}

// Ensure a device has exactly the per-type fields its type uses (called on create and type change).
export function normalizeDevice(d) {
  d.label ??= '';
  d.notes ??= '';
  d.breakerId ??= null;
  d.verified ??= false;
  d.wallId ??= null;
  d.rot ??= 0;
  const keep = { outlet: ['gfci', 'afci'], cable: ['port'], ethernet: ['port'], switch: ['switchKind'], light: ['lightKind'] }[d.type] ?? [];
  for (const k of ['gfci', 'afci', 'port', 'switchKind', 'lightKind']) if (!keep.includes(k)) delete d[k];
  if (d.type === 'outlet') { d.gfci ??= false; d.afci ??= false; }
  if (LOW_VOLTAGE.has(d.type)) d.port ??= '';
  if (d.type === 'switch') d.switchKind ??= 'single';
  if (d.type === 'light') d.lightKind ??= 'ceiling';
  // Low-voltage drops aren't on a breaker.
  if (LOW_VOLTAGE.has(d.type)) d.breakerId = null;
  return d;
}

// Devices that mount on a wall face (everything except ceiling-type lights).
export function isWallMounted(type, lightKind) {
  return type !== 'light' || lightKind === 'wall';
}
export const AREA_KINDS = ['room', 'garage', 'attic', 'exterior', 'stair'];
export const WALL_KINDS = ['exterior', 'interior'];
export const OPENING_KINDS = ['door', 'window', 'opening'];

let idCounter = 0;
export function id(prefix) {
  idCounter = (idCounter + 1) % 1296;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36).padStart(2, '0')}`;
}

const ORDINALS = ['First', 'Second', 'Third', 'Fourth'];
export const MAX_FLOORS = 4;

export function floorNames(count) {
  return count === 1 ? ['Main Floor'] : Array.from({ length: count }, (_, i) => `${ORDINALS[i]} Floor`);
}

export function newHouse(name = 'My House', floorCount = 2) {
  const names = floorNames(floorCount);
  return {
    schemaVersion: SCHEMA_VERSION,
    meta: { name, modified: new Date().toISOString(), notes: '' },
    settings: { gridIn: 6, defaultWallIn: { exterior: 6, interior: 4 } },
    floors: names.map((n, i) => ({ id: `F${i + 1}`, name: n, order: i + 1 })),
    walls: [],
    openings: [],
    areas: [],
    devices: [],
    panels: [
      { id: 'p_main', name: 'Main', code: 'M', spaces: 30, location: '', notes: '', brand: '', model: '', mainAmps: null, busAmps: null, fedFromBreakerId: null },
      { id: 'p_sub', name: 'Sub', code: 'S', spaces: 20, location: '', notes: '', brand: '', model: '', mainAmps: null, busAmps: null, fedFromBreakerId: null },
    ],
    breakers: [],
    switchGroups: [],
  };
}

// Upgrade older documents one version at a time. Add a step here whenever SCHEMA_VERSION bumps:
//   MIGRATIONS[n] = doc => { ...transform vn into vn+1...; doc.schemaVersion = n + 1; return doc; }
const MIGRATIONS = {
  // v2: panel code/brand/model/ratings, breaker type/model, device numbers.
  1: doc => {
    for (const p of doc.panels) { delete p.code; }
    for (const p of doc.panels) normalizePanel(p, doc);
    doc.breakers.forEach(normalizeBreaker);
    renumberDevices(doc);
    doc.schemaVersion = 2;
    return doc;
  },
};

export function migrate(doc) {
  if (typeof doc.schemaVersion !== 'number') throw new Error('Not a house file: missing schemaVersion.');
  if (doc.schemaVersion > SCHEMA_VERSION) {
    return { doc, readOnly: true, warning: `File is schema v${doc.schemaVersion}; this app supports v${SCHEMA_VERSION}. Opened read-only.` };
  }
  // Fill any missing top-level collections so older/hand-edited files load cleanly.
  const fresh = newHouse();
  for (const k of Object.keys(fresh)) if (k !== 'schemaVersion' && doc[k] === undefined) doc[k] = fresh[k];
  while (doc.schemaVersion < SCHEMA_VERSION) {
    const step = MIGRATIONS[doc.schemaVersion];
    if (!step) throw new Error(`No migration from schema v${doc.schemaVersion}.`);
    doc = step(doc);
  }
  return { doc, readOnly: false, warning: null };
}

// Panel slot math: odd slots on the left, even on the right, numbered top to bottom.
// A 2-pole breaker at position n also occupies n+2 (next row, same side).
export function slotsOf(breaker) {
  return breaker.poles === 2 ? [breaker.position, breaker.position + 2] : [breaker.position];
}
export function slotRow(n) { return Math.ceil(n / 2); }
export function slotSide(n) { return n % 2 === 1 ? 'left' : 'right'; }

// Returns a list of human-readable problems; empty means valid.
export function validate(doc) {
  const errs = [];
  const ids = new Set();
  const dup = (x, what) => { if (ids.has(x.id)) errs.push(`Duplicate id ${x.id} (${what})`); ids.add(x.id); };
  if (!doc.floors.length) errs.push('The house has no floors');
  const floorIds = new Set(doc.floors.map(f => f.id));
  doc.floors.forEach(f => dup(f, 'floor'));
  doc.walls.forEach(w => { dup(w, 'wall'); if (!floorIds.has(w.floorId)) errs.push(`Wall ${w.id} has unknown floor`); });
  const wallIds = new Set(doc.walls.map(w => w.id));
  doc.openings.forEach(o => { dup(o, 'opening'); if (!wallIds.has(o.wallId)) errs.push(`Opening ${o.id} has unknown wall`); });
  doc.areas.forEach(a => { dup(a, 'area'); if (a.points.length < 3) errs.push(`Area ${a.name || a.id} has fewer than 3 points`); });
  doc.panels.forEach(p => dup(p, 'panel'));
  const breakerIds = new Set(doc.breakers.map(b => b.id));
  const used = new Map(); // panelId:slot -> breaker id
  for (const b of doc.breakers) {
    dup(b, 'breaker');
    const panel = doc.panels.find(p => p.id === b.panelId);
    if (!panel) { errs.push(`Breaker ${b.id} has unknown panel`); continue; }
    for (const s of slotsOf(b)) {
      if (s < 1 || s > panel.spaces) errs.push(`Breaker ${b.label || b.id} slot ${s} is outside ${panel.name} (1–${panel.spaces})`);
      const key = `${b.panelId}:${s}`;
      if (used.has(key)) errs.push(`Slot ${s} in ${panel.name} is used by two breakers`);
      used.set(key, b.id);
    }
  }
  doc.panels.forEach(p => {
    if (p.fedFromBreakerId && !breakerIds.has(p.fedFromBreakerId)) errs.push(`Panel ${p.name} is fed from an unknown breaker`);
  });
  doc.devices.forEach(d => {
    dup(d, 'device');
    if (!DEVICE_TYPES.includes(d.type)) errs.push(`Device ${d.id} has unknown type ${d.type}`);
    if (d.breakerId && !breakerIds.has(d.breakerId)) errs.push(`Device ${d.id} is on an unknown breaker`);
  });
  const nums = new Map();
  for (const d of doc.devices) {
    if (!d.num) { errs.push(`Device ${d.id} has no number`); continue; }
    if (nums.has(d.num)) errs.push(`Device number ${d.num} is used twice`);
    nums.set(d.num, d.id);
  }
  const codes = new Set();
  for (const p of doc.panels) { if (codes.has(p.code)) errs.push(`Panel code ${p.code} is used twice`); codes.add(p.code); }
  const switchSeen = new Set();
  doc.switchGroups.forEach(g => {
    dup(g, 'switch group');
    g.switchIds.forEach(s => { if (switchSeen.has(s)) errs.push(`Switch ${s} is in more than one group`); switchSeen.add(s); });
    if (g.switchIds.length > 2) errs.push(`Switch group ${g.id} has more than two switches`);
  });
  return errs;
}

// ---------- lookup & cascading delete ----------
const COLLECTIONS = { wall: 'walls', opening: 'openings', area: 'areas', device: 'devices', breaker: 'breakers', group: 'switchGroups' };

// Returns {kind, obj} for any id in the plan collections, or null.
export function findById(doc, objId) {
  for (const [kind, key] of Object.entries(COLLECTIONS)) {
    const obj = doc[key].find(o => o.id === objId);
    if (obj) return { kind, obj };
  }
  return null;
}

// Delete objects and everything that depends on them.
export function deleteIds(doc, ids) {
  const del = new Set(ids);
  for (const o of doc.openings) if (del.has(o.wallId)) del.add(o.id);
  for (const b of doc.breakers) if (del.has(b.panelId)) del.add(b.id);
  doc.panels = doc.panels.filter(p => !del.has(p.id));
  for (const key of Object.values(COLLECTIONS)) doc[key] = doc[key].filter(o => !del.has(o.id));
  for (const d of doc.devices) {
    if (d.breakerId && del.has(d.breakerId)) d.breakerId = null;
    if (d.wallId && del.has(d.wallId)) d.wallId = null;
  }
  for (const p of doc.panels) if (p.fedFromBreakerId && del.has(p.fedFromBreakerId)) p.fedFromBreakerId = null;
  for (const g of doc.switchGroups) {
    g.switchIds = g.switchIds.filter(x => !del.has(x));
    g.loadIds = g.loadIds.filter(x => !del.has(x));
  }
  doc.switchGroups = doc.switchGroups.filter(g => g.switchIds.length > 0);
}

// The smallest area on a floor containing point p (so a closet inside a bedroom wins), or null.
export function areaAt(doc, floorId, p) {
  let best = null, bestA = Infinity;
  for (const a of doc.areas) {
    if (a.floorId !== floorId || !pointInPolygon(p, a.points)) continue;
    const A = Math.abs(polygonArea(a.points));
    if (A < bestA) { best = a; bestA = A; }
  }
  return best;
}

// ---------- floors ----------
// A floor's number in device codes is its `order` (R103 = floor 1). New floors take the next number,
// and deleting a floor never renumbers the others, so existing device numbers stay valid.
export function addFloor(doc, name) {
  const order = Math.max(0, ...doc.floors.map(f => f.order)) + 1;
  let n = order;
  while (doc.floors.some(f => f.id === `F${n}`)) n++;
  const floor = { id: `F${n}`, name: name || `${ORDINALS[doc.floors.length] ?? `Floor ${order}`} Floor`, order };
  doc.floors.push(floor);
  return floor;
}

// Everything that would go if this floor were deleted.
export function floorContents(doc, floorId) {
  return {
    walls: doc.walls.filter(w => w.floorId === floorId).map(w => w.id),
    areas: doc.areas.filter(a => a.floorId === floorId).map(a => a.id),
    devices: doc.devices.filter(d => d.floorId === floorId).map(d => d.id),
  };
}

export function deleteFloor(doc, floorId) {
  if (doc.floors.length < 2) return false;
  const c = floorContents(doc, floorId);
  deleteIds(doc, [...c.walls, ...c.areas, ...c.devices]);
  doc.floors = doc.floors.filter(f => f.id !== floorId);
  return true;
}

// ---------- buildings ----------
// Separate structures (a detached garage, a shed) are just walls and rooms drawn some distance from the
// house. For printing we group everything into buildings: items whose extents are within `gapIn` of each
// other belong together. Exterior areas (patios, yards) don't join buildings; they extend the one building
// they overlap, if exactly one. Returns [{index, name, bounds}] with the largest footprint first.
export function buildings(doc, gapIn = 120) {
  const rects = [];
  const rectOf = pts => {
    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
  };
  for (const w of doc.walls) rects.push({ r: rectOf([w.a, w.b]) });
  for (const a of doc.areas) if (a.kind !== 'exterior') rects.push({ r: rectOf(a.points), area: a });
  for (const d of doc.devices) rects.push({ r: rectOf([d]) });
  const near = (a, b) => a.minX - gapIn <= b.maxX && b.minX - gapIn <= a.maxX && a.minY - gapIn <= b.maxY && b.minY - gapIn <= a.maxY;
  // Union-find over rectangles that are near each other.
  const parent = rects.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) if (near(rects[i].r, rects[j].r)) parent[find(i)] = find(j);
  const groups = new Map();
  rects.forEach((x, i) => {
    const g = groups.get(find(i)) ?? { bounds: null, areas: [] };
    const b = g.bounds;
    g.bounds = b ? { minX: Math.min(b.minX, x.r.minX), minY: Math.min(b.minY, x.r.minY), maxX: Math.max(b.maxX, x.r.maxX), maxY: Math.max(b.maxY, x.r.maxY) } : { ...x.r };
    if (x.area) g.areas.push(x.area);
    groups.set(find(i), g);
  });
  const list = [...groups.values()];
  for (const a of doc.areas.filter(a => a.kind === 'exterior')) {
    const ar = rectOf(a.points);
    const hit = list.filter(g => near(g.bounds, ar));
    if (hit.length === 1) {
      const b = hit[0].bounds;
      hit[0].bounds = { minX: Math.min(b.minX, ar.minX), minY: Math.min(b.minY, ar.minY), maxX: Math.max(b.maxX, ar.maxX), maxY: Math.max(b.maxY, ar.maxY) };
    }
  }
  const size = g => (g.bounds.maxX - g.bounds.minX) * (g.bounds.maxY - g.bounds.minY);
  list.sort((a, b) => size(b) - size(a));
  return list.map((g, index) => {
    const biggest = g.areas.sort((a, b) => Math.abs(polygonArea(b.points)) - Math.abs(polygonArea(a.points)))[0];
    return { index, name: index === 0 ? 'Main building' : biggest?.name ?? `Building ${index + 1}`, bounds: g.bounds };
  });
}

export const inBounds = (p, b) => p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;

// Does anything exist on this floor inside these bounds?
export function floorHasContent(doc, floorId, b) {
  const inside = pts => pts.some(p => inBounds(p, b));
  return doc.walls.some(w => w.floorId === floorId && inside([w.a, w.b])) ||
    doc.areas.some(a => a.floorId === floorId && a.kind !== 'exterior' && inside(a.points)) ||
    doc.devices.some(d => d.floorId === floorId && inBounds(d, b));
}

export function wallLength(w) { return Math.hypot(w.b.x - w.a.x, w.b.y - w.a.y); }

// ---------- panels & circuits ----------
// Distinct, saturated colors that read well as thin strokes on white. New breakers take the
// first color not already used.
export const PALETTE = [
  '#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#1aa3a3', '#f032e6', '#9a6324',
  '#7a7a00', '#000075', '#d4a000', '#1b9e77', '#d95f02', '#7570b3', '#c51b7d', '#66a61e',
  '#2c7fb8', '#8c510a', '#01665e', '#b2182b', '#5e3c99', '#e7298a', '#4d4d4d', '#a6761d',
];

export function nextColor(doc) {
  const used = new Set(doc.breakers.map(b => b.color));
  return PALETTE.find(c => !used.has(c)) ?? PALETTE[doc.breakers.length % PALETTE.length];
}

// Problem with putting a breaker (position, poles) in a panel, or null if it fits.
export function slotProblem(doc, panelId, position, poles, ignoreId = null) {
  const panel = doc.panels.find(p => p.id === panelId);
  const want = slotsOf({ position, poles });
  for (const s of want) if (s < 1 || s > panel.spaces) return `Slot ${s} is outside ${panel.name} (1–${panel.spaces})`;
  for (const b of doc.breakers) {
    if (b.panelId !== panelId || b.id === ignoreId) continue;
    const clash = slotsOf(b).find(s => want.includes(s));
    if (clash) return `Slot ${clash} is already used by ${breakerName(doc, b)}${b.label ? ` (${b.label})` : ''}`;
  }
  return null;
}

// "Main 7" or "Main 7/9" for a 2-pole breaker.
export function breakerName(doc, b) {
  const panel = doc.panels.find(p => p.id === b.panelId);
  return `${panel?.name ?? '?'} ${slotsOf(b).join('/')}`;
}

// "Main 7 · Kitchen counter · 20A"
export function breakerTitle(doc, b) {
  return [breakerName(doc, b), b.label || 'unlabeled', `${b.amps}A`].join(' · ');
}

// The panel a breaker feeds (subpanel feeder), or undefined.
export function fedPanel(doc, breakerId) {
  return doc.panels.find(p => p.fedFromBreakerId === breakerId);
}

// Breakers devices can be assigned to (everything except subpanel feeders), sorted by panel then slot.
export function assignableBreakers(doc) {
  const order = new Map(doc.panels.map((p, i) => [p.id, i]));
  return doc.breakers.filter(b => !fedPanel(doc, b.id))
    .sort((a, b) => order.get(a.panelId) - order.get(b.panelId) || a.position - b.position);
}

// Per-breaker device statistics: {total, verified, byType: {type: n}, rooms: [names]}.
export function circuitStats(doc) {
  const stats = new Map(doc.breakers.map(b => [b.id, { total: 0, verified: 0, byType: {}, rooms: new Set() }]));
  for (const d of doc.devices) {
    const s = d.breakerId && stats.get(d.breakerId);
    if (!s) continue;
    s.total++;
    if (d.verified) s.verified++;
    s.byType[d.type] = (s.byType[d.type] ?? 0) + 1;
    s.rooms.add(areaAt(doc, d.floorId, d)?.name ?? 'Exterior');
  }
  for (const s of stats.values()) s.rooms = [...s.rooms].sort();
  return stats;
}

// Devices that should be on a circuit but aren't (low-voltage drops don't count).
export function unassignedDevices(doc) {
  return doc.devices.filter(d => !d.breakerId && !LOW_VOLTAGE.has(d.type));
}

// ---------- switch links ----------
// A switch group = the switches that control the same loads: 1 switch (single-pole) or 2 (a 3-way pair).
// Loads can be any line-voltage device except a switch (lights, half-hot outlets, fans, disposals…).
// A switch is in at most one group; a load may be in several (e.g. a fan with separate fan/light switches).

export const isSwitchable = d => d && d.type !== 'switch' && !LOW_VOLTAGE.has(d.type);

export function groupOf(doc, switchId) {
  return doc.switchGroups.find(g => g.switchIds.includes(switchId)) ?? null;
}

// Switch ids controlling a load.
export function switchesFor(doc, loadId) {
  return doc.switchGroups.filter(g => g.loadIds.includes(loadId)).flatMap(g => g.switchIds);
}

// Add or remove a load from a switch's group (creating the group on first use). Returns true if now linked.
export function toggleLoad(doc, switchId, loadId) {
  let g = groupOf(doc, switchId);
  if (!g) { g = { id: id('g'), switchIds: [switchId], loadIds: [] }; doc.switchGroups.push(g); }
  const i = g.loadIds.indexOf(loadId);
  if (i >= 0) g.loadIds.splice(i, 1); else g.loadIds.push(loadId);
  cleanSwitchGroups(doc);
  return i < 0;
}

// Make switch b the 3-way partner of switch a: b joins a's group, bringing its own loads along.
// Returns an error message (e.g. a third switch would make it a 4-way) or null.
export function pairSwitches(doc, a, b) {
  let ga = groupOf(doc, a);
  const gb = groupOf(doc, b);
  if (ga && ga === gb) return null;
  if (!ga) { ga = { id: id('g'), switchIds: [a], loadIds: [] }; doc.switchGroups.push(ga); }
  const incoming = gb ? gb.switchIds : [b];
  if (ga.switchIds.length + incoming.length > 2) return 'A 3-way has exactly two switches (4-way switching isn\'t supported).';
  if (gb) {
    for (const l of gb.loadIds) if (!ga.loadIds.includes(l)) ga.loadIds.push(l);
    doc.switchGroups = doc.switchGroups.filter(g => g !== gb);
  }
  ga.switchIds.push(...incoming);
  for (const d of doc.devices) if (ga.switchIds.includes(d.id)) d.switchKind = '3way';
  return null;
}

// Split a switch out of its 3-way pair; it keeps no loads (the partner keeps them).
export function unpairSwitch(doc, switchId) {
  const g = groupOf(doc, switchId);
  if (!g || g.switchIds.length < 2) return;
  g.switchIds = g.switchIds.filter(s => s !== switchId);
  for (const d of doc.devices) if (d.id === switchId || g.switchIds.includes(d.id)) d.switchKind = 'single';
}

// Drop references that no longer make sense (device deleted, or its type changed) and empty groups.
export function cleanSwitchGroups(doc) {
  const byId = new Map(doc.devices.map(d => [d.id, d]));
  for (const g of doc.switchGroups) {
    g.switchIds = g.switchIds.filter(s => byId.get(s)?.type === 'switch');
    g.loadIds = [...new Set(g.loadIds)].filter(l => isSwitchable(byId.get(l)));
  }
  doc.switchGroups = doc.switchGroups.filter(g => g.switchIds.length && (g.loadIds.length || g.switchIds.length > 1));
}
