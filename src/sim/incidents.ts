// What goes wrong on the line that a camera can see but the line's own sensors don't report, and the
// operators don't notice in passing. They are the early signs of a stop:
//
// - Gradual ones develop over some minutes of running: a hose working loose, an oil leak, a label web
//   running off its rollers. Once far enough gone, the equipment stops.
// - Sudden ones are something out of place: a pen on the belt, a part on a mover, a pen tilted in its
//   fixture. They go round with the belt until a robot runs into them, they wedge, or the pen leaves.
//
// The stop itself is as evident as any other: the PLC reports it and an operator is called. Only the
// cause was visible beforehand. Someone who is warned in time (warnings.ts) puts it right with the
// guard door open for some seconds, and the stop never comes.
//
// None of it raises an alarm or an MES event of its own. The host logs when each one starts, how it
// develops, what it stops and how it ends: the ground truth to score a detector against.
import { raise } from './alarms';
import { RETRY, busyCameras, cameraOf } from './apart';
import type { LineConfig, PartType } from './config';
import { nextFailure } from './devices';
import { type Leaf, guardAt, zones } from './guards';
import { type RngState, random, uniform } from './rng';
import { forward, pose, trackLength } from './track';
import type { AlarmId, Mover, PlantState, Robot } from './types';
import { signRisk } from './upkeep';
import { incidentOver } from './warnings';

export const SUDDEN_KINDS = ['loosePen', 'droppedPart', 'missingSpring', 'tiltedPen', 'emptyMover', 'jam'] as const;
export const GRADUAL_KINDS = ['looseHose', 'oilLeak', 'looseGripper', 'debris', 'crookedPart', 'labelWeb', 'trayStack', 'dragging', 'beltSplice'] as const;
export const INCIDENT_KINDS = [...SUDDEN_KINDS, ...GRADUAL_KINDS] as const;
export type GradualKind = (typeof GRADUAL_KINDS)[number];
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

export const INCIDENT_TEXT: Record<IncidentKind, string> = {
  loosePen: 'Pen lying loose on the belt',
  droppedPart: 'Part dropped on a mover',
  missingSpring: 'Pen without its spring',
  tiltedPen: 'Pen tilted in its fixture',
  emptyMover: 'Pen fallen out of its mover',
  jam: 'Mover stuck: movers pile up',
  looseHose: 'Air hose working loose on a robot',
  oilLeak: 'Oil running down a robot gantry',
  looseGripper: 'Gripper working loose: parts hang askew',
  debris: 'Plastic shavings piling up at a press',
  crookedPart: 'Parts riding up on a feeder track',
  labelWeb: 'Label web running off its rollers',
  trayStack: 'Empty trays stacked crooked',
  dragging: 'Mover dragging and skewing',
  beltSplice: 'Belt splice coming apart',
};

/** What each gradual one stops once it is far enough gone, for the panel. */
export const LEADS_TO: Record<GradualKind, string> = {
  looseHose: 'axis fault',
  oilLeak: 'axis fault',
  looseGripper: 'axis fault',
  debris: 'press overload',
  crookedPart: 'feeder jam',
  labelWeb: 'dial jam',
  trayStack: 'tray jam',
  dragging: 'mover stuck',
  beltSplice: 'belt stop',
};

export const isGradual = (kind: IncidentKind): kind is GradualKind => (GRADUAL_KINDS as readonly string[]).includes(kind);

export interface Incident {
  id: number;
  kind: IncidentKind;
  /** Sim time it started. */
  t: number;
  /** Station it is at, or was nearest to when it started (its camera should see it). */
  station: string;
  /** How far it has developed, 0..1 (1 from the start for the sudden ones). */
  k: number;
  /** Gradual: how much it develops per second of running, and how far until it stops the equipment. */
  growth: number;
  breaks: number;
  /** Seconds an operator needs to put it right (a jam: to free the mover). */
  work: number;
  /** The stop it has led to (a Call's id in people.ts): repairing that puts it right too. */
  stop?: string;
  /** Someone has been called to see to it, at this half of a door, and for how long it has waited (s). */
  seen?: { door: number; leaf: Leaf; waited: number };
  /** Gradual: the robot or feeder (by id) it is on, or 'label', 'destacker' or 'belt'. */
  target?: string;
  /** missingSpring, tiltedPen, emptyMover, droppedPart, jam, dragging: the mover. */
  moverId?: number;
  /** emptyMover: the pen that fell out of it, if that landed on the belt (an incident of its own). */
  pen?: number;
  /** jam: seconds the belt has been running under it. */
  still?: number;
  /** loosePen: where it lies on the belt, as a loop position and an offset across it (m, + outward). */
  s?: number;
  offset?: number;
  /** loosePen: the pen as built so far, and whether its housing is of an odd batch (oddities.ts). */
  parts?: PartType[];
  odd?: boolean;
  /** droppedPart: what was dropped, and where on the mover's top plate (a along, r outward, m). */
  part?: PartType;
  a?: number;
  r?: number;
  /** Turn about the vertical (rad) for parts lying down and jammed movers; tilt from vertical (rad) for tiltedPen. */
  angle: number;
}

/**
 * What happened to an incident, for the host's log: it started, developed (each quarter), stopped the
 * line, or ended: `fixed` before it stopped anything, `repaired` with the stop it caused, or `gone`
 * by itself (the pen was unloaded).
 */
export interface IncidentChange {
  event: 'start' | 'develop' | 'stop' | 'end';
  t: number;
  incident: Incident;
  /** Loop position of what goes round with the belt. */
  position: number | null;
  how?: 'fixed' | 'repaired' | 'gone';
}

export interface IncidentState {
  list: Incident[];
  nextId: number;
  /** Own random stream, so incidents (until they stop something) don't change what the line itself does. */
  rng: RngState;
  /** They also happen by themselves, at the rates in the config; seconds of running until the next of each sort. */
  natural: boolean;
  /** How many times as often as the config says they happen by themselves now (INCIDENT_RATE; see Simulation). */
  rate: number;
  /**
   * They and the oddities keep apart, one at a time in view of each camera (INCIDENTS_APART; see apart.ts):
   * what would come about by itself where a camera already sees something goes elsewhere, or waits.
   */
  apart: boolean;
  next: { gradual: number; sudden: number };
  /** How likely each gradual one is near each camera station now (see likely), brought up to date every second. */
  odds: number[];
  /** Not yet taken by the host. */
  log: IncidentChange[];
  /** How many have led to a stop, and how many an operator put right before they did. */
  stops: number;
  averted: number;
}

/** How far either side of a station its camera sees movers on the belt (m). */
const IN_VIEW = 0.3;
/** Someone called to something on the move waits for it this far ahead (m), and gives up after this long (s). */
const AHEAD = 1;
const GIVE_UP = 150;
/** The PLC misses a mover that hasn't moved with the belt running and the way clear for this long (s). */
export const JAM_NOTICED = 8;
/** A loose pen's length along the belt (it lies lengthwise), with a little play. */
export const PEN_LENGTH = 0.13;
/** How askew a dragging mover gets (rad), fully developed. */
export const DRAG_SKEW = 0.14;
/** Log entries kept if nobody takes them. */
const MAX_LOG = 500;

export function createIncidents(seed: number): IncidentState {
  return { list: [], nextId: 1, rng: { seed: (seed ^ 0x5eed1) | 0 }, natural: true, rate: 1, apart: false, next: { gradual: -1, sudden: -1 }, odds: [], log: [], stops: 0, averted: 0 };
}

function note(p: PlantState, event: IncidentChange['event'], incident: Incident, how?: IncidentChange['how']): void {
  const { log } = p.incidents;
  log.push({ event, t: p.t, incident: { ...incident }, position: movingAt(p, incident), ...(how ? { how } : {}) });
  if (log.length > MAX_LOG) log.shift();
}

function end(p: PlantState, x: Incident, how: NonNullable<IncidentChange['how']>): void {
  const st = p.incidents;
  st.list = st.list.filter((y) => y !== x);
  if (how === 'fixed' && x.kind !== 'jam') st.averted++;
  note(p, 'end', x, how);
  // (A mover that sticks during an E-stop hasn't stopped anything if it is freed before the belt runs again.)
  incidentOver(p, x, x.kind === 'jam' && how === 'repaired' && x.still! < JAM_NOTICED ? 'fixed' : how);
  // Putting a pen back in its mover takes it off the belt.
  const pen = how !== 'gone' && st.list.find((y) => y.id === x.pen);
  if (pen) {
    st.list = st.list.filter((y) => y !== pen);
    note(p, 'end', pen, how);
    incidentOver(p, pen, how as 'fixed' | 'repaired');
  }
}

/** It has stopped the line: from here on it is the stop that is repaired. */
function stopped(p: PlantState, x: Incident, stop: string): void {
  x.stop = stop;
  p.incidents.stops++;
  note(p, 'stop', x);
}

/** The PLC has noticed a stuck mover. If nothing else brought it about, that is the first its log says of the stop. */
export function jamReported(p: PlantState, x: Incident): void {
  const stop = incidentCall(x);
  if (p.incidents.list.some((y) => y.stop === stop)) return;
  p.incidents.stops++;
  note(p, 'stop', { ...x, stop });
}

/** A stop has been repaired: whatever caused it is put right with it. */
export function repaired(p: PlantState, stop: string): void {
  for (const x of p.incidents.list.filter((y) => y.stop === stop)) end(p, x, 'repaired');
}

/** Someone goes over the machine behind a door, and puts right what they come across that hasn't stopped it yet. */
export function putRight(p: PlantState, cfg: LineConfig, door: number, found: (kind: GradualKind) => boolean): void {
  for (const x of [...p.incidents.list]) {
    if (isGradual(x.kind) && found(x.kind) && !x.stop && movingAt(p, x) === null && accessTo(p, cfg, x).door === door) end(p, x, 'fixed');
  }
}

/** The id an operator is called to an incident by. */
export const incidentCall = (x: Incident) => (x.kind === 'jam' ? `jam-${x.moverId}` : `incident-${x.id}`);

// ---- Where they are ----------------------------------------------------------------------------

/** Loop position of something that goes round with the belt; null for what is fixed to a machine. */
export function movingAt(p: PlantState, x: Incident): number | null {
  if (x.kind === 'beltSplice') return p.splice;
  if (x.moverId !== undefined) return p.movers[x.moverId - 1].s;
  return x.s ?? null;
}

/** The half door nearest to a place on the loop. */
export const doorAt = (cfg: LineConfig, s: number) => {
  const at = pose(cfg.track, s);
  return guardAt(at.x, at.y > 0);
};

/** The half door it can be got at through, now. */
export function accessTo(p: PlantState, cfg: LineConfig, x: Incident): { door: number; leaf: Leaf } {
  const s = movingAt(p, x);
  if (s !== null) return doorAt(cfg, s);
  const z = zones(cfg);
  if (x.target === 'label') return z.alarms.labelRoll;
  if (x.target === 'destacker') return z.alarms.destacker;
  return z.robots[x.target!] ?? z.feeders[x.target!];
}

/** Calls an operator to it: to its machine, or for something on the move to where it comes by next. */
export function callTo(p: PlantState, cfg: LineConfig, x: Incident): void {
  const s = movingAt(p, x);
  const at = s !== null && p.beltSpeed > 0.01 && x.kind !== 'jam' ? doorAt(cfg, (s + AHEAD) % trackLength(cfg.track)) : accessTo(p, cfg, x);
  x.seen = { door: at.door, leaf: at.leaf, waited: 0 };
}

/**
 * An operator looking in at a door sees what lies where it shouldn't, if it is right there: a pen on
 * the belt or a part on a mover. They don't see what is only slightly off.
 */
export function noticeAt(p: PlantState, cfg: LineConfig, door: number): void {
  for (const x of p.incidents.list) {
    if ((x.kind === 'loosePen' || x.kind === 'droppedPart') && !x.seen && !x.stop && accessTo(p, cfg, x).door === door) callTo(p, cfg, x);
  }
}

// ---- Starting them -----------------------------------------------------------------------------

/** Robots a camera sees, with the station they belong to. (Nothing watches the two reject stations.) */
const robots = (cfg: LineConfig) => cfg.stations.filter((d) => d.kind !== 'reject').flatMap((d) => (d.robots ?? []).map((r) => ({ id: r.id, station: d, source: r.source, step: r.step })));

/** What a gradual one can happen to, and the station it is at (or nearest to). */
function targets(cfg: LineConfig, kind: Exclude<GradualKind, 'dragging' | 'beltSplice'>): { id: string; station: string }[] {
  const of = (list: ReturnType<typeof robots>) => list.map((r) => ({ id: r.id, station: r.station.id }));
  switch (kind) {
    case 'looseHose':
    case 'oilLeak':
      return of(robots(cfg));
    case 'looseGripper':
      return of(robots(cfg).filter((r) => r.source));
    case 'debris':
      return of(robots(cfg).filter((r) => r.step === 'springBase'));
    case 'crookedPart':
      return cfg.feeders.map((f) => {
        const user = robots(cfg).find((r) => r.source === f.id);
        return { id: f.id, station: user?.station.id ?? (f.id === cfg.orienter.feeder ? cfg.distribution.stations[0] : cfg.dial.station) };
      });
    case 'labelWeb':
      return [{ id: 'label', station: cfg.dial.station }];
    case 'trayStack':
      return [{ id: 'destacker', station: cfg.layout.tray.station }];
  }
}

const pickOne = <T>(rng: RngState, list: T[]): T => list[Math.floor(random(rng) * list.length)];

/**
 * Starts an incident near `station` (or a random station). Returns it, or null if none fits now.
 * `seconds`: how long a gradual one takes to develop in full (it stops something a little before).
 */
export function injectIncident(p: PlantState, cfg: LineConfig, kind: IncidentKind, station?: string, seconds?: number): Incident | null {
  return inject(p, cfg, kind, station, seconds);
}

/** `ok`: whether a gradual one may start near a station (see apart.ts); it goes to the nearest such place. */
function inject(p: PlantState, cfg: LineConfig, kind: IncidentKind, station?: string, seconds?: number, ok: (station: string) => boolean = () => true): Incident | null {
  const st = p.incidents;
  const rng = st.rng;
  const def = station ? cfg.stations.find((d) => d.id === station) : pickOne(rng, cfg.stations);
  if (!def) return null;
  const inc = isGradual(kind) ? gradual(p, cfg, kind, def, seconds, ok) : sudden(p, cfg, kind, def);
  if (!inc) return null;
  st.list.push(inc);
  note(p, 'start', inc);
  // A pen that falls out of its mover lands on the belt behind it (if there's room; else it falls
  // into the machine, out of sight).
  if (kind === 'emptyMover') {
    const m = p.movers[inc.moverId! - 1];
    const s = freeSpot(p, cfg, m.s, 0, 0.3);
    if (s !== null) {
      const pen: Incident = { ...base(p, cfg, 'loosePen', def.id), s, offset: 0.01, angle: 0.08, parts: [...m.load!.parts], ...(m.load!.odd ? { odd: true } : {}) };
      inc.pen = pen.id;
      st.list.push(pen);
      note(p, 'start', pen);
    }
  }
  return inc;
}

function base(p: PlantState, cfg: LineConfig, kind: IncidentKind, station: string): Incident {
  const work = kind === 'jam' ? cfg.faults.jamRepair : isGradual(kind) ? cfg.incidents.care : cfg.incidents.pickUp;
  return { id: p.incidents.nextId++, kind, t: p.t, station, k: 1, growth: 0, breaks: 1, work: uniform(p.incidents.rng, ...work), angle: 0 };
}

function gradual(p: PlantState, cfg: LineConfig, kind: GradualKind, def: LineConfig['stations'][number], seconds: number | undefined, ok: (station: string) => boolean): Incident | null {
  const { rng, list } = p.incidents;
  const L = trackLength(cfg.track);
  const start = (station: string): Incident => ({
    ...base(p, cfg, kind, station),
    k: 0,
    growth: 1 / (seconds ?? uniform(rng, ...cfg.incidents.develops)),
    breaks: uniform(rng, 0.8, 1),
    angle: random(rng) < 0.5 ? -1 : 1,
  });
  /** The station nearest to something that is on the move. */
  const nearest = (at: number) => cfg.stations.reduce((a, b) => (apart(b.s, at) < apart(a.s, at) ? b : a)).id;
  const apart = (a: number, b: number) => Math.min(forward(a, b, L), forward(b, a, L));
  if (kind === 'beltSplice') return list.some((x) => x.kind === kind) || !ok(nearest(p.splice)) ? null : { ...start(nearest(p.splice)), target: 'belt' };
  if (kind === 'dragging') {
    const free = p.movers.filter((m) => !list.some((x) => x.moverId === m.id) && ok(nearest(m.s)));
    if (!free.length) return null;
    const m = free.reduce((a, b) => (forward(b.s, def.s, L) < forward(a.s, def.s, L) ? b : a));
    return { ...start(nearest(m.s)), moverId: m.id };
  }
  // The nearest to the station that nothing is wrong with yet.
  const away = (x: { station: string }) => apart(cfg.stations.find((d) => d.id === x.station)!.s, def.s);
  const free = targets(cfg, kind).filter((x) => !list.some((y) => y.target === x.id) && ok(x.station));
  if (!free.length) return null;
  const least = Math.min(...free.map(away));
  const at = pickOne(rng, free.filter((x) => away(x) < least + 1e-6));
  return { ...start(at.station), target: at.id };
}

function sudden(p: PlantState, cfg: LineConfig, kind: IncidentKind, def: LineConfig['stations'][number]): Incident | null {
  const { rng, list } = p.incidents;
  const L = trackLength(cfg.track);
  // Movers the station camera will see, best first: in view and coming up to the station, in view
  // past it, then on their way, but only those that get there before their pen is unloaded (a pen
  // incident ends at unload). Movers that already have an incident are left out.
  const taken = new Set(list.map((x) => x.moverId));
  const unload = cfg.stations.find((d) => d.kind === 'unload');
  const toUnload = (m: Mover) => (unload ? forward(m.s, unload.s, L) : Infinity);
  const coming = (m: Mover) => forward(m.s, def.s, L);
  const past = (m: Mover) => forward(def.s, m.s, L);
  const free = p.movers.filter((m) => !taken.has(m.id) && toUnload(m) > 0.02);
  const by = (f: (m: Mover) => number) => (a: Mover, b: Mover) => f(a) - f(b);
  const upstream = [
    ...free.filter((m) => coming(m) < IN_VIEW).sort(by(coming)),
    ...free.filter((m) => past(m) > 0 && past(m) < IN_VIEW && toUnload(m) > 0.5).sort(by(past)),
    ...free.filter((m) => coming(m) >= IN_VIEW && coming(m) <= toUnload(m)).sort(by(coming)),
  ];
  const inView = upstream.filter((m) => Math.min(coming(m), past(m)) < IN_VIEW);
  const start = () => base(p, cfg, kind, def.id);
  switch (kind) {
    case 'loosePen': {
      // Dropped onto the belt in a gap between movers coming up to the station, so it rides into
      // the camera's view; it looks like the pens being built there.
      const s = freeSpot(p, cfg, def.s, 0.15, 2);
      if (s === null) return null;
      return {
        ...start(),
        s,
        offset: uniform(rng, -0.015, 0.015),
        angle: uniform(rng, -0.12, 0.12),
        parts: [...(upstream.find((x) => x.load?.parts.length)?.load?.parts ?? ['body', 'spring', 'springBase', 'cartridge', 'housing'])],
      };
    }
    case 'droppedPart': {
      // A robot lets go of a part over a passing mover: it lies on the mover's top plate, beside
      // the fixture, and rides round with it.
      const parts: PartType[] = ['spring', 'cartridge', 'housing', 'body'];
      const m = upstream.find((x) => x.load);
      return m ? { ...start(), moverId: m.id, part: pickOne(rng, parts), a: uniform(rng, -0.03, 0.03), r: -uniform(rng, 0.025, 0.035), angle: uniform(rng, -0.5, 0.5) } : null;
    }
    case 'missingSpring': {
      // The spring shows through the body until the housing goes on, so pick a pen in that state.
      const m = upstream.find((x) => x.load?.parts.includes('spring') && !x.load.parts.includes('housing'));
      return m ? { ...start(), moverId: m.id } : null;
    }
    case 'tiltedPen':
    case 'emptyMover': {
      const m = upstream.find((x) => x.load && x.load.parts.length > 0);
      return m ? { ...start(), moverId: m.id, angle: kind === 'tiltedPen' ? uniform(rng, 0.15, 0.3) * (random(rng) < 0.5 ? -1 : 1) : 0 } : null;
    }
    case 'jam': {
      // A mover in the camera's view (one on the move rather than waiting at the gate), else the next one coming.
      const m = inView.find((x) => x.stoppedAt === null) ?? upstream[0] ?? p.movers.find((x) => !taken.has(x.id));
      return m ? jam(p, cfg, m, def.id) : null;
    }
  }
  return null;
}

/** A mover that sticks on the belt: the movers behind it pile up. */
function jam(p: PlantState, cfg: LineConfig, m: Mover, station: string): Incident {
  const { rng } = p.incidents;
  return { ...base(p, cfg, 'jam', station), moverId: m.id, still: 0, angle: uniform(rng, 0.04, 0.08) * (random(rng) < 0.5 ? -1 : 1) };
}

// ---- What they do to the line ------------------------------------------------------------------

/** How far a gradual one has developed on a piece of equipment (0: nothing wrong). */
export function wear(p: PlantState, kind: GradualKind, target: string): number {
  return p.incidents.list.find((x) => x.kind === kind && x.target === target)?.k ?? 0;
}

/** Extra slip of a mover that drags on the belt. */
export function dragOf(p: PlantState, moverId: number): number {
  return 0.35 * (p.incidents.list.find((x) => x.kind === 'dragging' && x.moverId === moverId)?.k ?? 0);
}

/** The pen has fallen out of a mover: there is nothing in it, whatever its tag says. */
export function isEmpty(p: PlantState, moverId: number): boolean {
  return p.incidents.list.some((x) => x.kind === 'emptyMover' && x.moverId === moverId);
}

/** The pen on a mover has no spring in it, whatever its tag says. */
export function lacksSpring(p: PlantState, moverId: number): boolean {
  return p.incidents.list.some((x) => x.kind === 'missingSpring' && x.moverId === moverId);
}

export function isStuck(p: PlantState, moverId: number): boolean {
  return p.incidents.list.some((x) => x.kind === 'jam' && x.moverId === moverId);
}

/**
 * A robot comes down on a mover. If something is wrong with the pen or the mover it may run into it,
 * and stops: returns the repair it takes, or 0. Closing on nothing where there should be a good pen
 * (`picking`) always stops it, so a pen that has fallen out is never packed.
 */
export function runsInto(p: PlantState, cfg: LineConfig, robotId: string, step: string | undefined, moverId: number, picking: boolean): Robot['fault'] {
  for (const x of p.incidents.list) {
    if (x.moverId !== moverId || x.stop) continue;
    const { strike } = cfg.incidents;
    const gone = x.kind === 'emptyMover' && picking;
    const chance = gone ? Number(p.movers[moverId - 1].tag.status === 'ok') : x.kind === 'missingSpring' ? (step === 'springBase' ? strike.missingSpring : 0) : x.kind === 'droppedPart' || x.kind === 'tiltedPen' || x.kind === 'emptyMover' ? strike[x.kind] : 0;
    if (chance === 0 || random(p.incidents.rng) >= chance) continue;
    stopped(p, x, robotId);
    return damage(p, cfg, step === 'springBase' ? cfg.faults.overloadRepair : cfg.faults.robotRepair);
  }
  return 0;
}

/** Repair work when something had been developing until it broke: more than the usual. */
const damage = (p: PlantState, cfg: LineConfig, range: [number, number]) => uniform(p.incidents.rng, ...range) * cfg.incidents.damage;

/** A gradual one has gone far enough: the equipment stops, if it is at work. Returns whether it did. */
function breakDown(p: PlantState, cfg: LineConfig, x: Incident): boolean {
  const f = cfg.faults;
  const zone = zones(cfg);
  const shut = (door: number) => p.guards[door].k === 0;
  /** (Nothing breaks down while it stands still.) */
  const alarm = (id: AlarmId): boolean => {
    if (p.alarms[id] > 0) return false;
    stopped(p, x, id);
    raise(p, cfg, p.incidents.rng, id);
    p.alarms[id] *= cfg.incidents.damage;
    return true;
  };
  switch (x.kind) {
    case 'looseHose':
    case 'oilLeak':
    case 'looseGripper':
    case 'debris': {
      const i = cfg.stations.findIndex((d) => d.robots?.some((r) => r.id === x.target));
      const robot = p.stations[i].robots[cfg.stations[i].robots!.findIndex((r) => r.id === x.target)];
      if (robot.fault > 0 || !shut(zone.stations[i].door) || (x.kind === 'debris' ? robot.phase !== 'press' : robot.phase !== 'move')) return false;
      stopped(p, x, x.target!);
      robot.faultKind = x.kind === 'debris' ? 'overload' : 'axis';
      robot.fault = damage(p, cfg, x.kind === 'debris' ? f.overloadRepair : f.robotRepair);
      return true;
    }
    case 'crookedPart': {
      const feeder = p.feeders.find((y) => y.id === x.target)!;
      if (feeder.jam > 0 || !p.feedersOn) return false;
      stopped(p, x, x.target!);
      feeder.jam = damage(p, cfg, f.feederRepair);
      return true;
    }
    case 'labelWeb':
      return p.dial.phase === 'index' && p.feedersOn && shut(zone.dial) && alarm('dialJam');
    case 'trayStack':
      return p.tray.changing > 0 && shut(zone.trays) && shut(zone.outfeed) && alarm('trayJam');
    case 'beltSplice':
      return alarm('belt');
    case 'dragging': {
      const m = p.movers[x.moverId! - 1];
      if (m.v < 0.05 || m.stoppedAt !== null) return false;
      wedge(p, cfg, x, m);
      return true;
    }
  }
  return false;
}

/** An incident brings a mover to a stop on the belt. */
function wedge(p: PlantState, cfg: LineConfig, cause: Incident, m: Mover): void {
  const stuck = jam(p, cfg, m, cfg.stations[p.gateOrder[m.nextGate]].id);
  // One that dragged sticks as askew as it was.
  if (cause.kind === 'dragging') stuck.angle = cause.angle * cause.k * DRAG_SKEW;
  p.incidents.list.push(stuck);
  stopped(p, cause, incidentCall(stuck));
  note(p, 'start', stuck);
}

// ---- Stepping ----------------------------------------------------------------------------------

/** The door of the machine each gradual one would be at near each camera station; null for what goes round the whole line. */
const doorsCache = new WeakMap<LineConfig, (number | null)[]>();
function gradualDoors(cfg: LineConfig): (number | null)[] {
  let doors = doorsCache.get(cfg);
  if (doors) return doors;
  const L = trackLength(cfg.track);
  const z = zones(cfg);
  const at = (id: string) => cfg.stations.find((d) => d.id === id)!.s;
  const apart = (a: string, b: string) => Math.min(forward(at(a), at(b), L), forward(at(b), at(a), L));
  doors = GRADUAL_KINDS.flatMap((kind) =>
    cfg.incidents.stations.map((station) => {
      if (kind === 'dragging' || kind === 'beltSplice') return null;
      const { id } = targets(cfg, kind).reduce((a, b) => (apart(b.station, station) < apart(a.station, station) ? b : a));
      return (id === 'label' ? z.alarms.labelRoll : id === 'destacker' ? z.alarms.destacker : (z.robots[id] ?? z.feeders[id])).door;
    }),
  );
  doorsCache.set(cfg, doors);
  return doors;
}

/** How likely each gradual one is near each camera station: its weight, times how dirty and worn the machine it comes from is. */
function likely(p: PlantState, cfg: LineConfig): number[] {
  const risks = p.upkeep.machines.map((_, door) => signRisk(p, cfg, door));
  const usual = risks.reduce((n, r) => n + r, 0) / risks.length;
  const n = cfg.incidents.stations.length;
  return gradualDoors(cfg).map((door, i) => (cfg.incidents.gradual[GRADUAL_KINDS[Math.floor(i / n)]] * (door === null ? usual : risks[door])) / n);
}

/** Picks an index by weight. */
function weighted(rng: RngState, weights: number[]): number {
  let left = random(rng) * weights.reduce((n, w) => n + w, 0);
  return Math.max(0, weights.findIndex((w) => (left -= w) <= 0));
}

/** Picks an index by weight, never one of weight 0 (there must be one above 0). */
function weightedSome(rng: RngState, weights: number[]): number {
  let i = weighted(rng, weights);
  // (Only by rounding, at the very end.)
  while (weights[i] <= 0 && i > 0) i--;
  return weights[i] > 0 ? i : weights.findIndex((w) => w > 0);
}

/**
 * Lets them happen by themselves now and then, somewhere a camera sees it: the gradual ones sooner where
 * a machine is dirty or worn. Kept apart (apart.ts), one goes to a camera that sees nothing yet; if
 * there is none, or nothing fits there now, it tries again after RETRY s of running.
 */
function stepNatural(p: PlantState, cfg: LineConfig, dt: number): void {
  const st = p.incidents;
  if (!st.natural || !cfg.faults.enabled) return;
  const { perHour, stations } = cfg.incidents;
  if (!st.odds.length || Math.floor(p.t) !== Math.floor(p.t - dt)) st.odds = likely(p, cfg);
  let pace = 0;
  for (const k of st.odds) pace += k;
  for (const sort of ['gradual', 'sudden'] as const) {
    const weights = cfg.incidents[sort] as Record<string, number>;
    if (st.next[sort] < 0) st.next[sort] = nextFailure(st.rng, 3600 / perHour[sort]);
    let all = 0;
    if (sort === 'gradual') for (const kind of GRADUAL_KINDS) all += weights[kind];
    // The rate speeds up the count, so a change of rate (at a change of shift) counts at once.
    st.next[sort] -= (sort === 'gradual' ? (dt * pace) / all : dt) * st.rate;
    if (st.next[sort] > 0) continue;
    st.next[sort] = -1;
    if (!st.apart) {
      if (sort === 'gradual') {
        const i = weighted(st.rng, st.odds);
        injectIncident(p, cfg, GRADUAL_KINDS[Math.floor(i / stations.length)], stations[i % stations.length]);
      } else {
        const kinds = Object.keys(weights) as IncidentKind[];
        injectIncident(p, cfg, kinds[weighted(st.rng, Object.values(weights))], pickOne(st.rng, stations));
      }
      continue;
    }
    const busy = busyCameras(p, cfg);
    const ok = (station: string) => !busy.has(cameraOf(cfg, station));
    let started: Incident | null = null;
    if (sort === 'gradual') {
      const odds = st.odds.map((w, i) => (ok(stations[i % stations.length]) ? w : 0));
      if (odds.some((w) => w > 0)) {
        const i = weightedSome(st.rng, odds);
        started = inject(p, cfg, GRADUAL_KINDS[Math.floor(i / stations.length)], stations[i % stations.length], undefined, ok);
      }
    } else {
      const kinds = Object.keys(weights) as IncidentKind[];
      const kind = kinds[weighted(st.rng, Object.values(weights))];
      // (A stuck mover isn't one a camera has to tell apart: it may stick anywhere.)
      const free = kind === 'jam' ? [...stations] : stations.filter(ok);
      if (free.length) started = inject(p, cfg, kind, pickOne(st.rng, free));
    }
    // Counted down as above: RETRY s of running at the present pace.
    if (!started) st.next[sort] = RETRY * st.rate * (sort === 'gradual' ? Math.max(pace / all, 1e-6) : 1);
  }
}

/** Develops them, moves what lies on the belt, and ends what is over. */
export function stepIncidents(p: PlantState, cfg: LineConfig, dt: number): void {
  const running = p.beltSpeed > 0.01;
  if (running) stepNatural(p, cfg, dt);
  for (const x of [...p.incidents.list]) {
    if (x.kind === 'jam') {
      if (running) x.still! += dt;
      continue;
    }
    if (x.seen && !p.attended.includes(incidentCall(x)) && movingAt(p, x) !== null) {
      // Someone waiting for it to come by doesn't wait for ever.
      x.seen.waited += dt;
      if (x.seen.waited > GIVE_UP) delete x.seen;
    }
    if (x.stop) continue;
    if (x.growth > 0) {
      if (!running || p.attended.includes(incidentCall(x))) continue;
      const quarter = Math.floor(x.k * 4);
      x.k = Math.min(1, x.k + x.growth * dt);
      if (Math.floor(x.k * 4) > quarter && x.k < 1) note(p, 'develop', x);
      if (x.k >= x.breaks) breakDown(p, cfg, x);
    } else if (x.kind === 'loosePen') carryPen(p, cfg, x, dt);
    // A pen incident lasts as long as that pen: when it is unloaded, the next one is fine. A part on
    // the mover stays there.
    else if (x.kind !== 'droppedPart' && !p.movers[x.moverId! - 1].load) end(p, x, 'gone');
  }
}

/**
 * Carried by the belt, a loose pen slides against the mover ahead when that one waits; the mover
 * behind pushes it along. The movers keep it room (see penSpace), so it never gets squeezed, but now
 * and then it catches on a stop gate and the mover behind it sticks.
 */
function carryPen(p: PlantState, cfg: LineConfig, x: Incident, dt: number): void {
  const L = trackLength(cfg.track);
  const clear = cfg.mover.length / 2 + PEN_LENGTH / 2;
  const from = x.s!;
  let s = from + p.beltSpeed * dt;
  const nearest = (dist: (m: Mover) => number) => p.movers.reduce((a, b) => (dist(b) < dist(a) ? b : a));
  const behind = nearest((m) => forward(m.s, s, L));
  if (forward(behind.s, s, L) < clear) s = behind.s + clear;
  const ahead = nearest((m) => forward(s % L, m.s, L));
  if (forward(s % L, ahead.s, L) < clear) s = ahead.s - clear;
  x.s = ((s % L) + L) % L;
  const moved = forward(from, x.s, L);
  if (moved > 0.5 || !cfg.stations.some((d) => forward(from, d.s, L) < moved) || random(p.incidents.rng) >= cfg.incidents.strike.loosePen) return;
  if (!isStuck(p, behind.id)) wedge(p, cfg, x, behind);
}

/** An operator at work on an incident. */
export function stepCare(p: PlantState, dt: number): void {
  for (const x of [...p.incidents.list]) {
    const id = incidentCall(x);
    if (!p.attended.includes(id)) continue;
    x.work -= dt;
    if (x.work > 0) continue;
    end(p, x, x.kind === 'jam' ? 'repaired' : 'fixed');
    if (x.kind === 'jam') repaired(p, id);
  }
}

/**
 * The middle of the nearest gap behind loop position `s`, `back` to `back + within` behind it, with
 * room for a pen lying lengthwise; null if there's none.
 */
function freeSpot(p: PlantState, cfg: LineConfig, s: number, back: number, within: number): number | null {
  const L = trackLength(cfg.track);
  const need = cfg.mover.length + PEN_LENGTH + 0.01;
  // Movers can't overtake, so sorted by position they are in loop order.
  const sorted = [...p.movers].sort((a, b) => a.s - b.s);
  let best: number | null = null;
  let bestD = Infinity;
  sorted.forEach((behind, k) => {
    const gap = forward(behind.s, sorted[(k + 1) % sorted.length].s, L);
    if (gap < need || p.incidents.list.some((x) => x.kind === 'loosePen' && forward(behind.s, x.s!, L) < gap)) return;
    const mid = (behind.s + gap / 2) % L;
    const d = forward(mid, s, L);
    if (d >= back && d <= back + within && d < bestD) {
      best = mid;
      bestD = d;
    }
  });
  return best;
}

/**
 * Room the loose pens take up in front of the mover at `s` (up to the next mover, `gap` ahead):
 * a pen on the belt keeps the movers either side of it apart.
 */
export function penSpace(p: PlantState, cfg: LineConfig, s: number, gap: number): number {
  const L = trackLength(cfg.track);
  let room = 0;
  for (const x of p.incidents.list) if (x.kind === 'loosePen' && forward(s, x.s!, L) < gap) room += PEN_LENGTH;
  return room;
}
