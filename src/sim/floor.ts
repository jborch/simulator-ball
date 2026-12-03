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
/**
 * Chairs in a row facing the line (+x), each with a computer on the desk behind it: whoever works at
 * it swivels round. `x`, `y` is the middle of the seat.
 */
export const CHAIRS: readonly Spot[] = [3.15, 4.05, 4.95].map((y) => ({ x: -6.7, y }));
/** The desk behind the chairs: its front and back edge (x) and its ends (y). */
export const DESK = { front: -7.02, back: -7.72, from: 2.7, to: 5.4, top: 0.75 } as const;
/**
 * Where the next shift stands during the handover: in a row in front of the chairs. More places, in
 * pairs reached from the aisle (the far one first), are only needed when the shifts change in quick
 * succession.
 */
export const HANDOVER: readonly Spot[] = [
  ...[4.0, 4.75, 5.5].map((y) => ({ x: -4.6, y })),
  ...[-3.8, -3.0, -2.2].flatMap((x) => [4.75, 4.0].map((y) => ({ x, y }))),
];
/** Test bench at the end wall, between two of its doors, and where people stand at it (facing -x). */
export const BENCH = { front: -8.3, back: -8.9, from: -3.4, to: -1.6, top: 0.95 } as const;
export const BENCH_PLACES: readonly Spot[] = [
  { x: -7.95, y: -2.05 },
  { x: -7.95, y: -2.95 },
];

/**
 * The cart the finished trays are put on: where it stands, outside the aisle past the tray outfeed,
 * and where people stand at it (facing -y). Whoever pushes it has it `ahead` of them. `inAirlock`:
 * where they stop with it in the airlock, with room for nobody else.
 */
export const CART = {
  stand: { x: -5.2, y: -3.35 } as Spot,
  ahead: 0.62,
  inAirlock: { x: DOOR.x, y: DOOR.wall + 1.05 } as Spot,
  from: { x: DOOR.x, y: DOOR.wall + 1.62 } as Spot,
} as const;

/**
 * The rack where the cleaning kit (cloths, spray, a bucket) and the service kit (a toolbox) stand, by the
 * end of the aisle, and where people stand to take one (facing -y).
 */
export const RACK = { front: -3.86, back: -4.26, from: -7.35, to: -6.0, top: 0.82 } as const;
export const KITS: Record<'clean' | 'service', Spot> = { clean: { x: -6.3, y: -3.35 }, service: { x: -7.1, y: -3.35 } };

/** Walkways: from the airlock door past the chairs, to the test bench, and the aisle round the line. */
const NODES = {
  door: { x: DOOR.x, y: DOOR.wall },
  inside: { x: DOOR.x, y: 5.85 },
  turn: { x: -5.5, y: 5.85 },
  chairs: { x: -5.5, y: 3.1 },
  side: { x: -5.5, y: -2.5 },
  bench: { x: -7.5, y: -2.5 },
  r0: { x: -4.6, y: 3.1 },
  r1: { x: 4.6, y: 3.1 },
  r2: { x: 4.6, y: -3.1 },
  r3: { x: -4.6, y: -3.1 },
  r4: { x: -4.6, y: -2.5 },
} as const satisfies Record<string, Spot>;
type Node = keyof typeof NODES;
/** The aisle round the line, in order (a closed loop). */
const RING: readonly Node[] = ['r0', 'r1', 'r2', 'r3', 'r4'];
const EDGES: readonly (readonly [Node, Node])[] = [
  ['door', 'inside'],
  ['inside', 'turn'],
  ['turn', 'chairs'],
  ['chairs', 'r0'],
  ['chairs', 'side'],
  ['side', 'bench'],
  ['side', 'r4'],
  ...RING.map((n, i) => [n, RING[(i + 1) % RING.length]] as const),
];
const FIRST_RING = EDGES.length - RING.length;
/** People keep this far to the right of the middle of a walkway, so they pass each other. */
const LANE = 0.28;
/** Corners are rounded over this distance. */
const CORNER = 0.45;

const dist = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);
const mix = (a: Spot, b: Spot, t: number): Spot => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Nearest point on the walkways. */
function project(p: Spot): { edge: number; at: Spot; d: number } {
  let best = { edge: 0, at: p, d: Infinity };
  EDGES.forEach(([m, n], edge) => {
    const [a, b] = [NODES[m], NODES[n]];
    const len = dist(a, b);
    const t = Math.min(1, Math.max(0, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / (len * len)));
    const at = mix(a, b, t);
    const d = dist(at, p);
    if (d < best.d - 1e-9) best = { edge, at, d };
  });
  return best;
}

/** Whether edge `e` may be walked from its first to its second end (or back), going `dir` round the line. */
const allowed = (e: number, forwards: boolean, dir?: 1 | -1) => e < FIRST_RING || !dir || forwards === dir > 0;

/** Shortest way along the walkways between two points on them (the corners passed), going `dir` round the line. */
function between(from: ReturnType<typeof project>, to: ReturnType<typeof project>, dir?: 1 | -1): Spot[] {
  if (from.edge === to.edge) {
    const a = NODES[EDGES[from.edge][0]];
    if (allowed(from.edge, dist(a, to.at) >= dist(a, from.at) - 1e-9, dir)) return [];
  }
  // Dijkstra over the few corners there are.
  const cost = new Map<Node, { d: number; via: Node | null }>();
  const done = new Set<Node>();
  const reach = (n: Node, d: number, via: Node | null) => {
    if (d < (cost.get(n)?.d ?? Infinity)) cost.set(n, { d, via });
  };
  const [s0, s1] = EDGES[from.edge];
  if (allowed(from.edge, false, dir)) reach(s0, dist(from.at, NODES[s0]), null);
  if (allowed(from.edge, true, dir)) reach(s1, dist(from.at, NODES[s1]), null);
  for (;;) {
    const next = [...cost].filter(([n]) => !done.has(n)).sort((a, b) => a[1].d - b[1].d)[0];
    if (!next) break;
    const [n, { d }] = next;
    done.add(n);
    EDGES.forEach(([a, b], e) => {
      if (a === n && allowed(e, true, dir)) reach(b, d + dist(NODES[a], NODES[b]), n);
      if (b === n && allowed(e, false, dir)) reach(a, d + dist(NODES[a], NODES[b]), n);
    });
  }
  const [e0, e1] = EDGES[to.edge];
  const ends: [Node, boolean][] = [[e0, true], [e1, false]];
  const last = ends
    .filter(([n, forwards]) => cost.has(n) && allowed(to.edge, forwards, dir))
    .sort((a, b) => cost.get(a[0])!.d + dist(NODES[a[0]], to.at) - cost.get(b[0])!.d - dist(NODES[b[0]], to.at))[0][0];
  const out: Spot[] = [];
  for (let n: Node | null = last; n; n = cost.get(n)!.via) out.unshift(NODES[n]);
  return out;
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
 * `dir`: only walk round the line in that direction; `lap`: go all the way round it once.
 */
export function route(from: Spot, to: Spot, dir?: 1 | -1, lap = false): Spot[] {
  const a = project(from);
  const b = project(to);
  // Someone already on the walkway just carries on from where they are.
  const onto = a.d < 0.5 ? [] : [a.at];
  const far = project(NODES.r2);
  const mid = lap ? [...between(a, far, dir), far.at, ...between(far, b, dir)] : between(a, b, dir);
  return round(distinct(keepRight(distinct([from, ...onto, ...mid, b.at, to])))).slice(1);
}

export function pathLength(from: Spot, path: readonly Spot[]): number {
  return path.reduce((sum, p, i) => sum + dist(i ? path[i - 1] : from, p), 0);
}
