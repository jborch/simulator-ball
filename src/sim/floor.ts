// Floor plan of the hall around the line: the door people come and go by, the chairs where the
// operators wait, and the walkways between them. Shared by the simulation (where people walk) and
// the 3D view (where the door and the chairs are drawn). Plan coordinates as in track.ts: x to the
// right, y "up" in the top view (the view's z is -y).

export interface Spot {
  x: number;
  y: number;
}

/**
 * The airlock door in the back wall (`wall` is the wall's y), and the small room behind it. People
 * appear and disappear only in there, with the door shut, so nobody is ever seen doing it.
 */
export const DOOR = { x: -8, wall: 6.6, width: 1.25, height: 2.22, depth: 2.05, halfWidth: 0.74 } as const;
/** Where people stand inside the airlock (clear of the door leaves, which open inwards). */
export const AIRLOCK: readonly Spot[] = [
  { x: DOOR.x + 0.32, y: DOOR.wall + 1.62 },
  { x: DOOR.x - 0.32, y: DOOR.wall + 1.62 },
  { x: DOOR.x + 0.32, y: DOOR.wall + 1.05 },
  { x: DOOR.x - 0.32, y: DOOR.wall + 1.05 },
];

/** How far the body moves back from the feet, and down, when someone sits down. */
export const SIT = { back: 0.42, drop: 0.36 } as const;
/** Chairs in a row facing the line (+x). `x`, `y` is the middle of the seat. */
export const CHAIRS: readonly Spot[] = [3.15, 4.05, 4.95].map((y) => ({ x: -6.7, y }));
/**
 * Where the next shift stands during the handover, in front of the chairs. The first row is enough
 * unless the shifts change in quick succession; the others are reached from the aisle, so they fill
 * from the far end.
 */
export const HANDOVER: readonly Spot[] = Array.from({ length: 9 }, (_, i) => ({ x: -4.6 + 0.8 * Math.floor(i / 3), y: 4.0 + 0.75 * (i < 3 ? i : 2 - (i % 3)) }));

/** Walkway from the airlock door to the line, ending at a corner of the aisle round it. */
const SPINE: readonly Spot[] = [
  { x: DOOR.x, y: DOOR.wall },
  { x: DOOR.x, y: 5.85 },
  { x: -5.5, y: 5.85 },
  { x: -5.5, y: 3.1 },
  { x: -4.6, y: 3.1 },
];
/** The aisle round the line (a closed loop), starting where the walkway joins it. */
const RING: readonly Spot[] = [
  { x: -4.6, y: 3.1 },
  { x: 4.6, y: 3.1 },
  { x: 4.6, y: -3.1 },
  { x: -4.6, y: -3.1 },
];
/** People keep this far to the right of the middle of a walkway, so they pass each other. */
const LANE = 0.28;
/** Corners are rounded over this distance. */
const CORNER = 0.45;

const dist = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
const mix = (a: Spot, b: Spot, t: number): Spot => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Nearest point of a polyline: how far along it, and how far away it is. */
function project(line: readonly Spot[], p: Spot): { u: number; d: number; at: Spot } {
  let best = { u: 0, d: Infinity, at: line[0] };
  let start = 0;
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1];
    const b = line[i];
    const len = dist(a, b);
    const t = Math.min(1, Math.max(0, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (len * len)));
    const at = mix(a, b, t);
    const d = dist(at, p);
    if (d < best.d) best = { u: start + t * len, d, at };
    start += len;
  }
  return best;
}

/** The corners of a polyline passed going from `u0` to `u1` (either way). */
function corners(line: readonly Spot[], u0: number, u1: number): Spot[] {
  const out: Spot[] = [];
  let u = 0;
  for (let i = 1; i < line.length; i++) {
    u += dist(line[i - 1], line[i]);
    if (u > Math.min(u0, u1) + 1e-6 && u < Math.max(u0, u1) - 1e-6) out.push(line[i]);
  }
  return u0 <= u1 ? out : out.reverse();
}

const LOOP = [...RING, RING[0]];
const LOOP_LENGTH = LOOP.slice(1).reduce((sum, p, i) => sum + dist(LOOP[i], p), 0);

/** Along the aisle from `u0` to `u1`, in direction `dir`. */
function around(u0: number, u1: number, dir: 1 | -1): Spot[] {
  if (dir > 0 ? u1 >= u0 : u1 <= u0) return corners(LOOP, u0, u1);
  return dir > 0 ? [...corners(LOOP, u0, LOOP_LENGTH), RING[0], ...corners(LOOP, 0, u1)] : [...corners(LOOP, u0, 0), RING[0], ...corners(LOOP, LOOP_LENGTH, u1)];
}

/** Moves each inner point of a path to the right-hand lane (the ends stay where they are). */
function keepRight(path: Spot[]): Spot[] {
  const dir = (a: Spot, b: Spot) => ({ x: (b.x - a.x) / dist(a, b), y: (b.y - a.y) / dist(a, b) });
  return path.map((p, i) => {
    if (i === 0 || i === path.length - 1) return p;
    const a = dir(path[i - 1], p);
    const b = dir(p, path[i + 1]);
    // Normals to the right, joined so both legs lie LANE from the middle (limited on sharp turns).
    const k = LANE / Math.max(0.5, 1 + a.x * b.x + a.y * b.y);
    return { x: p.x + (a.y + b.y) * k, y: p.y - (a.x + b.x) * k };
  });
}

/** Cuts the corners of a path with short curves. */
function round(path: Spot[]): Spot[] {
  const out: Spot[] = [path[0]];
  for (let i = 1; i < path.length - 1; i++) {
    const [a, p, b] = [path[i - 1], path[i], path[i + 1]];
    const from = mix(p, a, Math.min(0.5, CORNER / dist(a, p)));
    const to = mix(p, b, Math.min(0.5, CORNER / dist(p, b)));
    for (let k = 0; k <= 4; k++) out.push(mix(mix(from, p, k / 4), mix(p, to, k / 4), k / 4));
  }
  out.push(path[path.length - 1]);
  return out;
}

/** Drops points that (nearly) coincide with the one before; the last point always stays. */
function distinct(path: Spot[]): Spot[] {
  const out: Spot[] = [];
  for (const p of path) if (!out.length || dist(out[out.length - 1], p) > 0.05) out.push(p);
  const end = path[path.length - 1];
  if (out.length > 1) out[out.length - 1] = end;
  else if (dist(out[0], end) > 1e-6) out.push(end);
  return out;
}

/**
 * The way from one place in the hall to another along the walkways, without the starting point.
 * `lap`: go once round the line on the way, in that direction.
 */
export function route(from: Spot, to: Spot, lap?: 1 | -1): Spot[] {
  const a = { s: project(SPINE, from), r: project(LOOP, from) };
  const b = { s: project(SPINE, to), r: project(LOOP, to) };
  const aSpine = a.s.d < a.r.d;
  const bSpine = b.s.d < b.r.d;
  const end = SPINE.slice(1).reduce((sum, p, i) => sum + dist(SPINE[i], p), 0);
  const mid: Spot[] = [];
  // Someone already on the walkway just carries on from where they are.
  const onto = Math.min(a.s.d, a.r.d) < 0.5 ? [] : [aSpine ? a.s.at : a.r.at];
  if (aSpine && bSpine && !lap) mid.push(...onto, ...corners(SPINE, a.s.u, b.s.u), b.s.at);
  else {
    const u0 = aSpine ? 0 : a.r.u;
    const u1 = bSpine ? 0 : b.r.u;
    mid.push(...onto);
    if (aSpine) mid.push(...corners(SPINE, a.s.u, end), RING[0]);
    const ahead = (((u1 - u0) % LOOP_LENGTH) + LOOP_LENGTH) % LOOP_LENGTH;
    if (lap && aSpine && bSpine) mid.push(...(lap > 0 ? RING.slice(1) : RING.slice(1).reverse()));
    else if (ahead > 1e-6) mid.push(...around(u0, u1, lap ?? (ahead <= LOOP_LENGTH / 2 ? 1 : -1)));
    if (bSpine) mid.push(RING[0], ...corners(SPINE, end, b.s.u), b.s.at);
    else mid.push(b.r.at);
  }
  return round(distinct(keepRight(distinct([from, ...mid, to])))).slice(1);
}

export function pathLength(from: Spot, path: readonly Spot[]): number {
  return path.reduce((sum, p, i) => sum + dist(i ? path[i - 1] : from, p), 0);
}
