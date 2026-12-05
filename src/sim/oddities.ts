// What looks unusual on camera but leads to nothing: the other side of the early signs of a stop
// (incidents.ts). A detector that flags them raises a false alarm, and sending someone to look costs the
// line a little for nothing.
//
// The operators bring most of them about. They leave a tool or a cloth behind, tape up a machine, or
// put a hand on the glass, always as they shut a guard door they have worked at. Someone who works there later
// takes it along, or it goes at the next cleaning or service. Now and then a batch of housings
// comes in a slightly different shade, and goes through the whole line like any other.
import { RETRY, busyCameras, cameraOf } from './apart';
import type { LineConfig } from './config';
import { nextFailure } from './devices';
import { type Leaf, guardAt, zones } from './guards';
import { type RngState, random, uniform } from './rng';
import { pose } from './track';
import type { PlantState } from './types';

export const ODDITY_KINDS = ['tool', 'cloth', 'tape', 'smudge', 'lot'] as const;
export type OddityKind = (typeof ODDITY_KINDS)[number];

export const ODDITY_TEXT: Record<OddityKind, string> = {
  tool: 'Tool left lying on a machine',
  cloth: 'Cloth left lying on a machine',
  tape: 'Strip of tape on a gantry',
  smudge: 'Hand print on the glass',
  lot: 'Housings in a slightly different shade',
};

export interface Oddity {
  id: number;
  kind: OddityKind;
  /** Sim time it started. */
  t: number;
  /** Station whose camera sees it (for a batch of housings: where they come in). */
  station: string;
  /** The half door it is behind, or on. */
  door: number;
  leaf: Leaf;
  /** Tools and cloths: which of SPOTS it lies on. */
  spot?: number;
  /** 0..1: which tool, how it lies, what colour the tape is. */
  look: number;
  /** A batch of housings: how many are still to come. */
  left?: number;
}

export interface OddityChange {
  event: 'start' | 'end';
  t: number;
  oddity: Oddity;
  /** `tidied` by an operator, or `gone`: the last of the batch has been collected. */
  how?: 'tidied' | 'gone';
}

export interface OddityState {
  list: Oddity[];
  nextId: number;
  /**
   * They also come about by themselves; seconds of running until the next odd batch of housings. (Kept
   * apart from the visible incidents and each other with them, PlantState.incidents.apart.)
   */
  natural: boolean;
  nextLot: number;
  /** Own random stream. */
  rng: RngState;
  /** Not yet taken by the host. */
  log: OddityChange[];
}

/**
 * Where things are left lying: free places on the decks within reach of a door, in view of a station's
 * camera (station-local, m).
 */
export const SPOTS: readonly { station: string; a: number; r: number }[] = [
  { station: 'EM11', a: -0.42, r: 0.49 },
  { station: 'EM11', a: 0.6, r: 0.52 },
  { station: 'EM14B', a: -0.48, r: 0.46 },
  { station: 'EM14B', a: 0.78, r: 0.4 },
  { station: 'EM40', a: -0.42, r: 0.46 },
  { station: 'EM40', a: 0.09, r: 0.31 },
  { station: 'EM41', a: -0.3, r: 0.28 },
  { station: 'EM41', a: 0.39, r: 0.43 },
  { station: 'EM60', a: -0.6, r: 0.34 },
  { station: 'EM60', a: -0.78, r: 0.55 },
];

/** Where along the belt the gantry leg stands that a station's camera sees best: what is taped up (RobotView.leg). */
const LEGS: Record<string, number> = { EM11: -0.228, EM14B: 0, EM40: -0.078, EM41: 0.168, EM60: 0.16 };

/** Log entries kept if nobody takes them. */
const MAX_LOG = 500;

export function createOddities(seed: number): OddityState {
  return { list: [], nextId: 1, natural: false, nextLot: -1, rng: { seed: (seed ^ 0x0dd17) | 0 }, log: [] };
}

function note(p: PlantState, change: Omit<OddityChange, 't'>): void {
  const { log } = p.oddities;
  log.push({ ...change, t: p.t, oddity: { ...change.oddity } });
  if (log.length > MAX_LOG) log.shift();
}

function end(p: PlantState, x: Oddity, how: NonNullable<OddityChange['how']>): void {
  p.oddities.list = p.oddities.list.filter((y) => y !== x);
  note(p, { event: 'end', oddity: x, how });
}

/** The half door in front of a place at a station. */
function behind(cfg: LineConfig, station: string, a = 0): { door: number; leaf: Leaf } {
  const at = pose(cfg.track, cfg.stations.find((d) => d.id === station)!.s);
  return guardAt(at.x + a * Math.cos(at.heading), at.y > 0);
}

/** Where one of a kind can be now, in view of a station's camera. */
function places(p: PlantState, cfg: LineConfig, kind: OddityKind): Pick<Oddity, 'station' | 'door' | 'leaf' | 'spot'>[] {
  const { list } = p.oddities;
  const free = <T extends { station: string; door: number; leaf: Leaf }>(all: T[]) => all.filter((x) => !list.some((y) => y.kind === kind && y.station === x.station && y.leaf === x.leaf));
  switch (kind) {
    case 'tool':
    case 'cloth':
      return SPOTS.map(({ station, a }, spot) => ({ station, ...behind(cfg, station, a), spot })).filter((x) => !list.some((y) => y.spot === x.spot));
    case 'tape':
      return free(Object.entries(LEGS).map(([station, a]) => ({ station, ...behind(cfg, station, a) })));
    case 'smudge':
      return free(cfg.incidents.stations.flatMap((station) => ([-1, 1] as const).map((leaf) => ({ station, door: behind(cfg, station).door, leaf }))));
    case 'lot':
      return list.some((y) => y.kind === kind) ? [] : [{ station: cfg.dial.station, ...zones(cfg).feeders[cfg.dial.feeder] }];
  }
}

function start(p: PlantState, cfg: LineConfig, kind: OddityKind, at: Pick<Oddity, 'station' | 'door' | 'leaf' | 'spot'>): Oddity {
  const st = p.oddities;
  const x: Oddity = { id: st.nextId++, kind, t: p.t, ...at, look: random(st.rng) };
  if (kind === 'lot') x.left = Math.round(uniform(st.rng, ...cfg.oddities.lot));
  st.list.push(x);
  note(p, { event: 'start', oddity: x });
  return x;
}

/** Starts one near `station` (or anywhere a camera sees it). Returns it, or null if there is no room for another. */
export function injectOddity(p: PlantState, cfg: LineConfig, kind: OddityKind, station?: string): Oddity | null {
  const at = places(p, cfg, kind).filter((x) => !station || kind === 'lot' || x.station === station);
  return at.length ? start(p, cfg, kind, at[Math.floor(random(p.oddities.rng) * at.length)]) : null;
}

/** What someone has just done behind a door. */
function workOf(call: string): 'clean' | 'service' | 'check' | 'other' | 'repair' {
  const kind = call.split('-')[0];
  return kind === 'clean' || kind === 'service' || kind === 'check' ? kind : kind === 'trays' || kind === 'incident' ? 'other' : 'repair';
}

/** Someone has gone over the machine behind a door, or had a good look at it: they leave it tidy. */
export function tidy(p: PlantState, door: number, work: 'clean' | 'service' | 'check'): void {
  for (const x of p.oddities.list.filter((y) => y.door === door)) {
    if (x.kind === 'tool' || x.kind === 'cloth' || (x.kind === 'smudge' && work !== 'service') || (x.kind === 'tape' && work === 'service')) end(p, x, 'tidied');
  }
}

/** An operator is about to shut the door they have worked at: what they take along, and what they leave behind. */
export function leaveDoor(p: PlantState, cfg: LineConfig, door: number, leaf: Leaf, call: string): void {
  const st = p.oddities;
  const { leave, takeAlong } = cfg.oddities;
  const work = workOf(call);
  const chance = (k: number) => random(st.rng) < k;
  for (const x of st.list.filter((y) => y.door === door && y.leaf === leaf && (y.kind === 'tool' || y.kind === 'cloth'))) if (chance(takeAlong)) end(p, x, 'tidied');
  if (!st.natural || !cfg.faults.enabled || work === 'check') return;
  for (const kind of ['tool', 'cloth', 'tape', 'smudge'] as const) {
    if (!chance(leave[kind][work] ?? 0)) continue;
    // Kept apart, nothing is left in view of a camera that sees something already.
    const busy = p.incidents.apart ? busyCameras(p, cfg) : null;
    const here = places(p, cfg, kind).filter((x) => x.door === door && x.leaf === leaf && !busy?.has(cameraOf(cfg, x.station)));
    if (here.length) start(p, cfg, kind, here[Math.floor(random(st.rng) * here.length)]);
  }
}

/** Whether the next housing out of the bowl is one of an odd batch. */
export function oddHousing(p: PlantState): boolean {
  const lot = p.oddities.list.find((x) => x.kind === 'lot');
  if (!lot?.left) return false;
  lot.left--;
  return true;
}

/**
 * Odd batches come now and then, and are over when the last of the housings has been collected (or
 * rejected). Kept apart, one waits while the camera at the feeder sees something else, trying again
 * every RETRY s; one due while the last batch is still about doesn't come, as usual.
 */
export function stepOddities(p: PlantState, cfg: LineConfig, dt: number): void {
  const st = p.oddities;
  if (st.natural && cfg.faults.enabled && p.feedersOn) {
    if (st.nextLot < 0) st.nextLot = nextFailure(st.rng, 3600 * cfg.oddities.lotEvery);
    st.nextLot -= dt;
    if (st.nextLot <= 0) {
      const wait = p.incidents.apart && !st.list.some((x) => x.kind === 'lot') && busyCameras(p, cfg).has(cameraOf(cfg, cfg.dial.station));
      st.nextLot = wait ? RETRY : -1;
      if (!wait) injectOddity(p, cfg, 'lot');
    }
  }
  const lot = st.list.find((x) => x.kind === 'lot');
  if (!lot || lot.left) return;
  const onLine =
    p.feeders.some((f) => f.items.some((x) => x.odd)) ||
    p.dial.slots.some((x) => x?.odd) ||
    Object.values(p.dial.jobs).some((x) => x !== null && x !== 'done' && x.odd) ||
    p.stations.some((s) => s.robots.some((r) => r.holding && (r.holding.kind === 'pen' ? r.holding.load.odd : r.holding.odd))) ||
    p.movers.some((m) => m.load?.odd) ||
    p.incidents.list.some((x) => x.odd) ||
    p.tray.odd.length > 0 ||
    p.trayLine.trays.some((x) => x.odd.length > 0) ||
    p.trayLine.odd.some((x) => x.length > 0);
  if (!onLine) end(p, lot, 'gone');
}
