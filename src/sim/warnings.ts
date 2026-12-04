// Warnings from outside: the video system (VMS) has seen something on a camera and asks for someone
// to look at a station (`check`), or to clean the machine there (`clean`). See docs/VMS-API.md.
//
// A warning doesn't stop anything and doesn't call anyone: the lamp on the nearer of the two HMIs
// blinks yellow until an operator notices it, walks over and reads the message. Then they go and see to
// it, behind an open guard door, where everything stands still meanwhile. So a false warning costs
// output, though less than a stop does. Afterwards they answer on the HMI what they found, which is
// the only way the VMS gets to know whether it was right.
//
// How soon the lamp is noticed follows from where people are and which way they face (`noticing`): at the
// computers they have their backs to the line, on a round they soon see it.
import type { LineConfig } from './config';
import { GUARD_DOORS, HMIS, type Leaf, hmiFor, zones } from './guards';
import { INCIDENT_TEXT, type Incident, accessTo, callTo, doorAt, incidentCall, isGradual, movingAt } from './incidents';
import { ODDITY_TEXT, tidy } from './oddities';
import { type RngState, random, uniform } from './rng';
import { forward, trackLength } from './track';
import type { PlantState } from './types';
import { order, upkeepCall } from './upkeep';

export const WARNING_COMMANDS = ['check', 'clean'] as const;
export type WarningCommand = (typeof WARNING_COMMANDS)[number];
/**
 * How it ended: something was wrong and they put it right (or cleaned what was dirty), nothing was wrong
 * (or it was clean enough), it had stopped the line before they got to it, or the sender withdrew it.
 */
export type WarningResult = 'fixed' | 'nothingFound' | 'stopped' | 'cancelled';

export interface Warning {
  id: number;
  command: WarningCommand;
  station: string;
  /** What the sender wrote, and their own reference. */
  message: string;
  ref: string | null;
  door: number;
  leaf: Leaf;
  /** The HMI it shows on. */
  hmi: number;
  /**
   * `raised`: the lamp blinks. `accepted`: an operator has read it and it is being seen to (the lamp is
   * steady). `done`: seen to, but not answered on the HMI yet. `closed`.
   */
  state: 'raised' | 'accepted' | 'done' | 'closed';
  /** Sim times. */
  t: number;
  acceptedAt: number | null;
  startedAt: number | null;
  doneAt: number | null;
  closedAt: number | null;
  /** Who has noticed the lamp, and who has last worked on it. */
  noticedBy: number | null;
  by: number | null;
  /** What it may be about: the incidents there when it was raised or read, and not over yet. */
  about: number[];
  /** Looking inside, when there is nothing in particular to see to: seconds left. */
  inspect: number | null;
  /** Seconds someone has worked on it behind the open door. */
  worked: number;
  result: WarningResult | null;
  /** What the operator says they found. */
  note: string;
  /** Number of the last change to it, counting all warnings. */
  rev: number;
  /** The last state the PLC has reported. */
  told: Warning['state'] | null;
}

export interface WarningState {
  /** Those that are open, oldest first; and the last MAX_CLOSED of the others, in the order they were closed. */
  list: Warning[];
  closed: Warning[];
  /** The last change to any that isn't kept any more. */
  dropped: number;
  nextId: number;
  rev: number;
  count: Record<WarningResult, number>;
  /** Own random stream. */
  rng: RngState;
}

export const MAX_OPEN = 20;
export const MAX_CLOSED = 500;
/** Someone sent to a station looks this far either side of it along the belt (m). */
const LOOK_ROUND = 0.9;
/** What goes round with the belt may have come this far past the station since the camera saw it (m). */
const CARRIED = 2.5;
/** They see something that develops once it has come this far. */
const VISIBLE = 0.1;
/** A machine less dirty than this didn't need cleaning. */
const DIRTY = 0.25;

export function createWarnings(seed: number): WarningState {
  return { list: [], closed: [], dropped: 0, nextId: 1, rev: 0, count: { fixed: 0, nothingFound: 0, stopped: 0, cancelled: 0 }, rng: { seed: (seed ^ 0x3a4b1) | 0 } };
}

const touch = (p: PlantState, w: Warning) => (w.rev = ++p.warnings.rev);

// ---- Where -------------------------------------------------------------------------------------

export interface Place {
  id: string;
  name: string;
  /** Loop position it is at (or, on a sub-line, where that joins the loop). */
  s: number;
  door: number;
  leaf: Leaf;
}

const cache = new WeakMap<LineConfig, Place[]>();

/** The stations a warning can be about: those on the loop, and those of the sub-lines beside it. */
export function places(cfg: LineConfig): Place[] {
  let all = cache.get(cfg);
  if (all) return all;
  const z = zones(cfg);
  const s = (id: string) => cfg.stations.find((d) => d.id === id)!.s;
  const on = (def: { id: string; name: string }, at: number, { door, leaf }: { door: number; leaf: Leaf }): Place => ({ id: def.id, name: def.name, s: at, door, leaf });
  all = cfg.stations.map((d, i) => on(d, d.s, z.stations[i]));
  for (const f of cfg.feeders) {
    const user = f.inline && cfg.stations.find((d) => d.robots?.some((r) => r.source === f.id));
    if (user) all.push(on(f.inline!, user.s, z.feeders[f.id]));
  }
  all.push(on(cfg.orienter, cfg.orienter.s, z.alarms.orienter));
  for (const d of [cfg.dial.load, cfg.dial.label, cfg.dial.inspect]) all.push(on(d, s(cfg.dial.station), z.alarms.dialJam));
  all.push(on(cfg.cartridges.denest, s(cfg.cartridges.station), doorAt(cfg, s(cfg.cartridges.station))));
  all.push(on(cfg.trays.check, s(cfg.layout.tray.station), z.collect));
  all.sort((a, b) => a.id.localeCompare(b.id));
  cache.set(cfg, all);
  return all;
}

/** Whether an operator looking at a place comes across something, up to `past` the station if it is on the move. */
function isThere(p: PlantState, cfg: LineConfig, x: Incident, at: Place, past = LOOK_ROUND): boolean {
  const L = trackLength(cfg.track);
  const s = movingAt(p, x);
  if (s !== null) return forward(s, at.s, L) <= LOOK_ROUND || forward(at.s, s, L) <= past;
  const own = cfg.stations.find((d) => d.id === x.station)!.s;
  return accessTo(p, cfg, x).door === at.door || Math.min(forward(own, at.s, L), forward(at.s, own, L)) <= LOOK_ROUND;
}

// ---- The sender's side -------------------------------------------------------------------------

/**
 * Raises a warning. The same command for the same station while one is open gives that one (`fresh`
 * false), and so does the same request again (by its `ref`) after that. Null if there is no such station,
 * or too many are open.
 */
export function raiseWarning(p: PlantState, cfg: LineConfig, req: { command: WarningCommand; station: string; message?: string; ref?: string }): { warning: Warning; fresh: boolean } | null {
  const st = p.warnings;
  const at = places(cfg).find((x) => x.id === req.station);
  if (!at) return null;
  const alike = (w: Warning) => w.command === req.command && w.station === req.station;
  const same = st.list.find(alike) ?? (req.ref ? st.closed.find((w) => alike(w) && w.ref === req.ref) : undefined);
  if (same) return { warning: same, fresh: false };
  if (st.list.length >= MAX_OPEN) return null;
  const w: Warning = {
    id: st.nextId++, command: req.command, station: at.id, message: req.message ?? '', ref: req.ref ?? null, door: at.door, leaf: at.leaf, hmi: hmiFor(at.door),
    state: 'raised', t: p.t, acceptedAt: null, startedAt: null, doneAt: null, closedAt: null, noticedBy: null, by: null,
    about: req.command === 'check' ? p.incidents.list.filter((x) => isThere(p, cfg, x, at, CARRIED)).map((x) => x.id) : [],
    inspect: null, worked: 0, result: null, note: '', rev: 0, told: null,
  };
  touch(p, w);
  st.list.push(w);
  return { warning: w, fresh: true };
}

/** Withdraws a warning that nobody has accepted yet. */
export function cancelWarning(p: PlantState, id: number): boolean {
  const w = p.warnings.list.find((x) => x.id === id);
  if (w?.state !== 'raised') return false;
  w.result = 'cancelled';
  close(p, w);
  return true;
}

function close(p: PlantState, w: Warning): void {
  const st = p.warnings;
  w.state = 'closed';
  w.closedAt = p.t;
  w.doneAt ??= p.t;
  st.count[w.result!]++;
  touch(p, w);
  st.list = st.list.filter((x) => x !== w);
  st.closed.push(w);
  if (st.closed.length > MAX_CLOSED) st.dropped = st.closed.shift()!.rev;
}

// ---- At the HMI --------------------------------------------------------------------------------

/** The lamp on an HMI: blinking while there is something to read, steady while that is being seen to. */
export function lamp(p: PlantState, hmi: number): 'off' | 'on' | 'blink' {
  const here = p.warnings.list.filter((w) => w.hmi === hmi);
  return here.some((w) => w.state === 'raised') ? 'blink' : here.length ? 'on' : 'off';
}

/**
 * How long it takes someone to notice a blinking lamp, on average (s): where they stand, and which
 * way they face (rad). It is bright and stands above the enclosure, so also over the line; but
 * nobody sees what is behind them.
 */
export function noticing(p: { x: number; y: number; heading: number }, hmi: number): number {
  const to = HMIS[hmi];
  const [dx, dy] = [to.x - p.x, to.y - p.y];
  const off = Math.atan2(dy, dx) - p.heading;
  const angle = Math.abs(off - 2 * Math.PI * Math.round(off / (2 * Math.PI)));
  if (angle > 1.75) return Infinity;
  // In the corner of the eye it takes longer, and so it does from afar and through the line.
  const aside = 2 + 18 * Math.max(0, (angle - 0.5) / 1.25) ** 2;
  return aside * (1 + (dx * dx + dy * dy) / 36) * (p.y > 0 === to.y > 0 ? 1 : 2);
}

/** Whether someone there notices it within `dt`. */
export const notices = (p: PlantState, at: { x: number; y: number; heading: number }, hmi: number, dt: number): boolean => random(p.warnings.rng) < dt / noticing(at, hmi);

/** Someone has read it: they know what to see to. What has been dealt with already is answered at once. */
export function acceptWarning(p: PlantState, cfg: LineConfig, w: Warning): void {
  w.state = 'accepted';
  w.acceptedAt = p.t;
  touch(p, w);
  if (w.command === 'clean') return;
  const at = places(cfg).find((x) => x.id === w.station)!;
  const sees = (x: Incident) => x.stop !== undefined || x.kind === 'jam' || !isGradual(x.kind) || x.k > VISIBLE;
  const found = p.incidents.list.filter((x) => (w.about.includes(x.id) || (!x.stop && isThere(p, cfg, x, at))) && sees(x));
  for (const x of found) if (!x.seen && !x.stop) callTo(p, cfg, x);
  w.about = found.map((x) => x.id);
  if (found.length || w.result) return;
  // (At what only looks odd, if that is what there is to see.)
  const odd = p.oddities.list.find((x) => x.station === w.station && x.kind !== 'lot');
  if (odd) [w.door, w.leaf] = [odd.door, odd.leaf];
  w.inspect = uniform(p.warnings.rng, ...cfg.warnings.inspect);
}

/** The operator answers those that have been seen to, and reads the next. */
export function atHmi(p: PlantState, cfg: LineConfig, hmi: number): void {
  const here = p.warnings.list.filter((w) => w.hmi === hmi);
  for (const w of here) if (w.state === 'done') close(p, w);
  const next = here.find((w) => w.state === 'raised');
  if (!next) return;
  acceptWarning(p, cfg, next);
  stepWarning(p, cfg, next, 0);
  if ((next.state as Warning['state']) === 'done') close(p, next);
}

// ---- Seeing to it ------------------------------------------------------------------------------

/** The id an operator is called to a look inside by. */
export const checkCall = (w: Warning) => `check-${w.id}`;

/** Whether a call (by its id) is work on a warning. */
export function isFor(p: PlantState, w: Warning, call: string): boolean {
  if (w.state !== 'accepted') return false;
  if (w.command === 'clean') return call === upkeepCall('clean', w.door);
  return call === checkCall(w) || p.incidents.list.some((x) => w.about.includes(x.id) && (call === x.stop || call === incidentCall(x)));
}

/** An incident is over: what that means for the warnings about it. */
export function incidentOver(p: PlantState, x: Incident, how: 'fixed' | 'repaired' | 'gone'): void {
  for (const w of p.warnings.list) {
    if (!w.about.includes(x.id)) continue;
    w.about = w.about.filter((id) => id !== x.id);
    if (how === 'gone' || w.result === 'fixed') continue;
    w.result = how === 'fixed' ? 'fixed' : 'stopped';
    w.note = how === 'fixed' ? INCIDENT_TEXT[x.kind] : `${INCIDENT_TEXT[x.kind]}: it had stopped the line by then`;
  }
}

/** A machine has been cleaned, which was `dirt` (0..1) dirty. */
export function cleaned(p: PlantState, door: number, dirt: number): void {
  for (const w of p.warnings.list) {
    if (w.result || w.command !== 'clean' || w.door !== door) continue;
    w.result = dirt >= DIRTY ? 'fixed' : 'nothingFound';
    w.note = dirt >= DIRTY ? `${GUARD_DOORS[door].name} was dirty: cleaned` : `${GUARD_DOORS[door].name} was clean enough`;
  }
}

function stepWarning(p: PlantState, cfg: LineConfig, w: Warning, dt: number): void {
  if (p.attended.some((id) => isFor(p, w, id))) {
    if (w.startedAt === null) {
      w.startedAt = p.t;
      touch(p, w);
    }
    w.worked += dt;
  }
  if (w.command === 'clean') {
    // (Once whatever else is being done to the machine is done.)
    if (!w.result && p.upkeep.machines[w.door].job === null) order(p, cfg, w.door, 'clean', true);
  } else {
    if (w.inspect !== null && p.attended.includes(checkCall(w))) {
      w.inspect -= dt;
      if (w.inspect <= 0) {
        const odd = p.oddities.list.filter((x) => x.door === w.door && x.kind !== 'lot').map((x) => ODDITY_TEXT[x.kind]);
        w.note = odd.length ? `Nothing wrong. Only: ${odd.join(', ')}` : 'Nothing wrong';
        tidy(p, w.door, 'check');
        w.inspect = null;
        w.result ??= 'nothingFound';
      }
    }
    // (What they have waited for in vain isn't seen any more.)
    w.about = w.about.filter((id) => p.incidents.list.some((x) => x.id === id && (x.seen || x.stop || x.kind === 'jam')));
    if (w.inspect === null && !w.about.length && !w.result) [w.result, w.note] = ['nothingFound', 'Nothing to be seen any more'];
  }
  if (!w.result || w.about.length || w.inspect !== null) return;
  w.state = 'done';
  w.doneAt = p.t;
}

export function stepWarnings(p: PlantState, cfg: LineConfig, dt: number): void {
  for (const w of p.warnings.list) if (w.state === 'accepted') stepWarning(p, cfg, w, dt);
}
