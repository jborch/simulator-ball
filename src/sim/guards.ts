// The enclosure round the line: glazed walls with a guard door at each machine. A door has two
// leaves that slide in front of each other, so one half of it can be open at a time. While a door is
// open, the equipment behind it stands still (safety interlock).
import type { LineConfig } from './config';
import { cells } from './cells';
import type { Spot } from './floor';
import { pose } from './track';
import type { AlarmId } from './types';

/** Half of a door: the one toward -x or +x. */
export type Leaf = -1 | 1;

export interface GuardDoorDef {
  /** "DOOR1" to "DOOR8", in the direction the movers run, from the infeed. */
  id: string;
  /** Machine base it belongs to (cells.ts), and its unit. */
  cell: string;
  unit: string;
  name: string;
  /** Middle and width of its opening along the line, and the plane of the wall (plan y, + for the back row). */
  x: number;
  w: number;
  y: number;
}

/** The wall stands this far in from the edge of the deck. */
const INSET = 0.034;
/** Height of the enclosure above the floor (m). */
export const ENCLOSURE_TOP = 1.84;
/** Closed bays round the ends of the loop: how far out, and how far either side of the middle. */
export const END_BAY = { x: 3.3, y: 0.62 } as const;
/** An operator at an open door stands this far out from it. */
const REACH = 0.42;

const UNIT: Record<string, string> = { UN01: 'UN01', EM13: 'UN01', EM14: 'UN01', EM15: 'UN01', UN02: 'UN02', EM00: 'UN02', UN03: 'UN03', EM61: 'UN03' };

/** Where the wall in front of a machine ends toward -x or +x: halfway to the next, or just short of the last deck's end. */
function edge(c: (typeof cells)[number], dir: -1 | 1): number {
  const end = c.x + (dir * c.w) / 2;
  const next = cells.filter((o) => o.z * c.z > 0 && (o.x - c.x) * dir > 0).map((o) => o.x - (dir * o.w) / 2);
  return next.length ? (end + next.reduce((a, b) => (Math.abs(b - end) < Math.abs(a - end) ? b : a))) / 2 : end - dir * 0.03;
}

export const GUARD_DOORS: readonly GuardDoorDef[] = cells.map((c, i) => ({
  id: `DOOR${i + 1}`,
  cell: c.id,
  unit: UNIT[c.id],
  name: c.name[0] + c.name.slice(1).toLowerCase(),
  x: (edge(c, -1) + edge(c, 1)) / 2,
  w: edge(c, 1) - edge(c, -1),
  y: -Math.sign(c.z) * (Math.abs(c.z) + c.d / 2 - INSET),
}));

/** The door in front of a place along the line (`above`: the back row), and which half of it. */
export function guardAt(x: number, above: boolean): { door: number; leaf: Leaf } {
  let door = -1;
  let best = Infinity;
  GUARD_DOORS.forEach((g, i) => {
    const d = Math.max(0, Math.abs(x - g.x) - g.w / 2);
    if (g.y > 0 === above && d < best) [door, best] = [i, d];
  });
  return { door, leaf: x < GUARD_DOORS[door].x ? -1 : 1 };
}

/** Where an operator stands at half a door. */
export function standAt(door: number, leaf: Leaf): Spot {
  const g = GUARD_DOORS[door];
  return { x: g.x + (leaf * g.w) / 4, y: g.y + Math.sign(g.y) * REACH };
}

export interface HmiDef extends Spot {
  id: string;
  /** Where people stand at it. */
  stand: Spot;
}

/**
 * The two HMIs, one on each side of the line: a panel on a column in front of the wall between two
 * machines, with a lamp on top. They face away from the line.
 */
export const HMIS: readonly HmiDef[] = ([['HMI1', 'UN02', 'EM00'], ['HMI2', 'UN01', 'EM13']] as const).map(([id, ...between]) => {
  const [a, b] = between.map((c) => GUARD_DOORS.find((d) => d.cell === c)!);
  const x = a.x + (Math.sign(b.x - a.x) * a.w) / 2;
  const y = Math.sign(a.y) * (Math.max(Math.abs(a.y), Math.abs(b.y)) + 0.11);
  return { id, x, y, stand: { x, y: y + Math.sign(y) * 0.55 } };
});

/** The HMI on the same side as a door. */
export const hmiFor = (door: number): number => HMIS.findIndex((h) => Math.sign(h.y) === Math.sign(GUARD_DOORS[door].y));

interface Access {
  door: number;
  leaf: Leaf;
}

export interface Zones {
  /** Door in front of each station's equipment, by station index. */
  stations: Access[];
  /** Where each robot (by id), feeder and sub-line alarm is got at. */
  robots: Record<string, Access>;
  feeders: Record<string, Access>;
  alarms: Record<Exclude<AlarmId, 'belt'>, Access>;
  orienter: number;
  dial: number;
  cartridges: number;
  trays: number;
  /** The end of the tray line, where the trays are collected. */
  outfeed: number;
  collect: Access;
}

const cache = new WeakMap<LineConfig, Zones>();

/** Which door each piece of equipment is behind. */
export function zones(cfg: LineConfig): Zones {
  const known = cache.get(cfg);
  if (known) return known;
  /** At loop position `s`, or `a` further along the belt. */
  const at = (s: number, a = 0): Access => {
    const p = pose(cfg.track, s);
    return guardAt(p.x + a * Math.cos(p.heading), p.y > 0);
  };
  const position = (id: string) => cfg.stations.find((d) => d.id === id)!.s;
  const orienter = at(cfg.orienter.s);
  const dialAt = position(cfg.dial.station);
  const dial = at(dialAt, cfg.dial.a);
  const trayAt = position(cfg.layout.tray.station);
  // A feeder stands behind the robot that picks from it, at the orienter, or at the housing dial.
  const collect = at(trayAt, cfg.trays.end + cfg.trays.stackAt);
  const feeder = (f: LineConfig['feeders'][number]): Access => {
    const user = cfg.stations.flatMap((d) => (d.robots ?? []).map((r) => ({ d, r }))).find(({ r }) => r.source === f.id);
    if (f.id === cfg.orienter.feeder) return orienter;
    return user ? at(user.d.s, user.r.home + (f.bowl ?? 0)) : at(dialAt, cfg.dial.a + (f.bowl ?? 0));
  };
  const z: Zones = {
    stations: cfg.stations.map((d) => at(d.s)),
    robots: Object.fromEntries(cfg.stations.flatMap((d) => (d.robots ?? []).map((r) => [r.id, at(d.s, r.home)]))),
    feeders: Object.fromEntries(cfg.feeders.map((f) => [f.id, feeder(f)])),
    alarms: { dialJam: dial, labelRoll: dial, orienter, destacker: at(trayAt, cfg.trays.destack), trayJam: at(trayAt, cfg.trays.destack) },
    orienter: orienter.door,
    dial: dial.door,
    cartridges: at(position(cfg.cartridges.station)).door,
    trays: at(trayAt).door,
    outfeed: collect.door,
    collect,
  };
  cache.set(cfg, z);
  return z;
}
