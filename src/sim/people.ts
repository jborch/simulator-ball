// The operators in the hall. Each shift has its own crew: they come in through the airlock, take
// over from the shift before, go to whatever calls for an operator and go home through the airlock.
// In between, the shifts work differently (STYLE): the day shift sits at the computers, works at
// the test bench and has things to do elsewhere; the night shift mostly walks the line.
//
// A stop (robot fault, feeder jam, stuck mover, alarm) is only worked off while an operator has the guard
// door open and works behind it: `PlantState.attended` lists what they have their hands on. So it
// lasts longer the further away the nearest free operator is, the longer they take to leave what they
// are doing, and longest when they are all busy. One operator does one thing at a time.
//
// The video system's warnings (warnings.ts) show as a blinking lamp on an HMI. Whoever notices it first walks
// over, reads it, goes to the station, and afterwards answers on the HMI what they found.
//
// They are also called, when nothing has stopped for it, to collect the finished trays. Those go onto a cart, which someone wheels out through the airlock when
// it is full and brings back empty. And when the crew isn't busy, one of them cleans or services a
// machine that is due for it (upkeep.ts): they fetch the kit for it from the rack first, and put it back after.
import type { LineConfig } from './config';
import { AIRLOCK, BENCH_PLACES, CART, CHAIRS, DOOR, HANDOVER, KITS, SIT, type Spot, pathLength, route } from './floor';
import { GUARD_DOORS, HMIS, type Leaf, standAt, zones } from './guards';
import { doorAt, incidentCall, movingAt, noticeAt } from './incidents';
import { leaveDoor } from './oddities';
import { type RngState, random, uniform } from './rng';
import { trackLength } from './track';
import { type AlarmId, type PlantState, SHIFTS, type Shift, type SimState } from './types';
import { type Job, kitFor, orderDue, upkeepCall } from './upkeep';
import { atHmi, checkCall, isFor, lamp, notices } from './warnings';

type Range = [number, number];

/** When each shift starts (local hour) and how many work it. */
export const SHIFT: Record<Shift, { from: number; to: number; crew: number }> = {
  day: { from: 6, to: 14, crew: 3 },
  evening: { from: 14, to: 22, crew: 3 },
  night: { from: 22, to: 6, crew: 2 },
};

export interface Style {
  /** How long they sit down at a time (s), and how likely it is at the computer (else facing the line). */
  seated: Range;
  computer: number;
  /** How long it takes to leave the computer or the test bench when something calls (s). */
  react: Range;
  /** What they get up for, by weight: a round of the line, the test bench, or something out of the hall. */
  round: number;
  bench: number;
  errand: number;
  /** Machines they stop and look at on a round. */
  stops: Range;
  /** How dirty and how worn (0..1) they let a machine get before they clean or service it. */
  due: Record<Job, number>;
}

/** How each shift works. (The day shift services early and lets the dirt wait, the night shift does it the other way round.) */
export const STYLE: Record<Shift, Style> = {
  day: { seated: [120, 300], computer: 0.9, react: [5, 15], round: 0.2, bench: 0.45, errand: 0.35, stops: [0, 1], due: { clean: 0.85, service: 0.6 } },
  evening: { seated: [60, 150], computer: 0.5, react: [3, 9], round: 0.6, bench: 0.3, errand: 0.1, stops: [0, 2], due: { clean: 0.7, service: 0.75 } },
  night: { seated: [15, 45], computer: 0.2, react: [1, 4], round: 0.95, bench: 0.05, errand: 0, stops: [2, 5], due: { clean: 0.55, service: 0.9 } },
};

/** The shift working at a local time (ms, as if it were UTC). */
export function shiftAt(localMs: number): Shift {
  const h = new Date(localMs).getUTCHours();
  return SHIFTS.find((s) => h >= SHIFT[s].from && h < SHIFT[s].to) ?? 'night';
}

/** Brings the scene's shift and lighting up to date with the time and their settings. */
export function updateScene(s: SimState): void {
  const sc = s.scene;
  sc.shift = sc.shiftMode === 'clock' ? shiftAt(s.epochMs + s.plant.t * 1000 + sc.localOffsetMs) : sc.shiftMode;
  sc.lighting = sc.lightingMode === 'shift' ? sc.shift : sc.lightingMode;
}

/** A place at a guard door. */
interface AtDoor {
  door: number;
  leaf: Leaf;
  x: number;
  y: number;
}

export interface Call extends AtDoor {
  /** The robot, feeder or alarm that has stopped, 'jam-<mover>', 'incident-<id>', 'check-<warning>', 'clean-<door>', 'service-<door>' or 'trays'. */
  id: string;
  /** Something has stopped: it goes before the rest. */
  stop: boolean;
  /** For something that goes round with the belt: whether it is at the door now. They wait for it, and hold the belt to take it. */
  comesBy?: boolean;
}

type Goal =
  | { type: 'seat'; chair: number }
  | { type: 'handover'; spot: number }
  | ({ type: 'call' } & Call)
  /** A stop on a round. */
  | ({ type: 'look' } & AtDoor)
  | { type: 'bench'; place: number }
  /** At an HMI, to read a warning or to answer one. */
  | { type: 'hmi'; hmi: number }
  /** At the cart: to put the trays they carry on it, to fetch it and wheel it out, or to put it back. */
  | { type: 'cart'; job: 'load' | 'fetch' | 'park' }
  /** At the rack: to take a kit for a call, or (without one) to put it back. */
  | { type: 'kit'; kit: Job; call?: string }
  /** Out through the airlock: home, or on an errand and back later. */
  | { type: 'exit' | 'errand'; slot: number };

/** What someone does where they are, for drawing: `door` is at a guard door that is moving. */
export type Act = 'none' | 'read' | 'type' | 'door' | 'work' | 'wipe' | 'carry' | 'push' | 'touch';

export interface Person {
  /** Who it is: the same people work the same shift every day (1–3 day, 4–6 evening, 7–8 night). */
  id: number;
  shift: Shift;
  /** `arriving`: hasn't taken over yet. `leaving`: on the way home (finishes what they're at first). */
  duty: 'arriving' | 'on' | 'leaving';
  /** Where the feet are, which way they face (rad, plan), speed, and how far they have walked. */
  x: number;
  y: number;
  heading: number;
  v: number;
  walked: number;
  /** 0 standing, 1 sitting. */
  sit: number;
  act: Act;
  goal: Goal;
  path: Spot[];
  /** Seconds before they set off (time to notice a call, or to get up one after another). */
  wait: number;
  /** Seconds spent at the station since its call was cleared. */
  idle: number;
  /** Seconds left of what they are at now (sitting, at the bench, looking at a machine). */
  until: number;
  /** Sitting at the computer, rather than facing the line. */
  computer: boolean;
  /** Machines still to look at on this round, and which way round the line it goes. */
  stops: AtDoor[];
  dir: 1 | -1;
  /** Seconds they have been waiting for someone in the way. */
  held: number;
  /** Own walking pace (m/s). */
  pace: number;
  /** Trays they carry, and whether they push the cart. */
  carry: number;
  push: boolean;
  /** The kit they have with them. */
  kit: Job | null;
}

export interface PeopleState {
  /** The shift whose crew is, or is taking over, on the line. */
  shift: Shift;
  list: Person[];
  /** Waiting outside to come in through the airlock: the next crew, or someone back from an errand. */
  entering: { id: number; duty: 'arriving' | 'on' }[];
  /** On an errand out of the hall, and for how much longer (s). */
  out: { id: number; back: number }[];
  /** Seconds left of the talk between the shifts; null when no handover is going on. */
  handover: number | null;
  /** Airlock door: 0 shut, 1 open. */
  door: number;
  /** The cart for the finished trays: in its place, pushed by someone, or out of the hall; and what is on it. */
  cart: { at: 'place' | 'pushed' | 'out'; trays: number };
  /** Calls that are up, oldest first, and for how long (s). */
  queue: { id: string; waited: number }[];
  rng: RngState;
}

const ACCEL = 2.2;
/** Turning speed (rad/s), and swivelling on a chair. */
const TURN = 3.6;
const SWIVEL = 2.2;
const DOOR_TIME = 1.1;
/** Sliding a guard door open or shut (s). */
export const GUARD_TIME = 1.4;
const SIT_TIME = 1.5;
const HANDOVER_TIME = 14;
/** How long someone stays at a station after its call has been cleared and the door is shut (s). */
const STAY = 3;
/** How long they look at a machine on a round, work at the test bench, and are out on an errand (s). */
const LOOK: Range = [5, 15];
const BENCH_TIME: Range = [60, 240];
const ERRAND: Range = [120, 420];
/** Time someone sitting and facing the line takes to notice a call (s). */
const NOTICE: Range = [0.6, 2];
/** Longest wait for someone in the way (s). */
const MAX_HELD = 4;
/** A call that has waited this long (s) goes before nearer ones. */
const PATIENCE = 45;
/** Putting the trays on the cart (s), and how many it takes to wheel it out. */
const LOAD_TIME = 4;
const CART_FULL = 18;
/** Taking a kit off the rack, or putting it back (s). */
const KIT_TIME = 1.5;
/** Someone at work on what can wait breaks off when a stop has waited this long (s): nobody else can go. */
const BREAK_OFF = 10;
/** Reading a warning on the HMI, and answering one (s). */
const READ_TIME = 7;
const ANSWER_TIME = 4;
/** How often they may notice a lamp (s). */
const GLANCE = 0.25;
/** Someone else answers a warning when whoever saw to it hasn't got round to it for this long (s). */
const UNANSWERED = 60;
/** Nobody stands this close to someone at an HMI (m). */
const ELBOW_ROOM = 0.6;
/** Place in the airlock of whoever wheels the cart out (the others are AIRLOCK's). */
const CART_SLOT = AIRLOCK.length;

const wrapAngle = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
const away = (p: Spot, q: Spot) => Math.hypot(p.x - q.x, p.y - q.y);
const inAirlock = (p: Spot) => p.y > DOOR.wall;
const mean = (r: Range) => (r[0] + r[1]) / 2;
/** Where they are going, rather than on the way or about to leave. */
const there = (p: Person) => p.path.length === 0 && p.v === 0 && p.wait <= 0;
const goingOut = (g: Goal): g is Extract<Goal, { slot: number }> => g.type === 'exit' || g.type === 'errand';

/** The ids of a shift's crew. */
export function crew(shift: Shift): number[] {
  const first = SHIFTS.slice(0, SHIFTS.indexOf(shift)).reduce((n, s) => n + SHIFT[s].crew, 1);
  return Array.from({ length: SHIFT[shift].crew }, (_, i) => first + i);
}

/** Where the feet are before sitting down on (or after getting up from) a chair. */
const chairFront = (i: number): Spot => ({ x: CHAIRS[i].x + SIT.back, y: CHAIRS[i].y });

/** The chair someone sits on, or is getting up from. */
function chairOf(p: Person): number {
  const body = { x: p.x - SIT.back * Math.cos(p.heading), y: p.y - SIT.back * Math.sin(p.heading) };
  return CHAIRS.reduce((best, c, i) => (away(c, body) < away(CHAIRS[best], body) ? i : best), 0);
}

/** Where someone sets off from. */
const origin = (p: Person): Spot => (p.sit > 0 ? chairFront(chairOf(p)) : p);

function person(rng: RngState, id: number, shift: Shift, at: Spot, goal: Goal, duty: Person['duty']): Person {
  return {
    id, shift, duty, x: at.x, y: at.y, heading: 0, v: 0, walked: 0, sit: 0, act: 'none', goal, path: [],
    wait: 0, idle: 0, until: 0, computer: false, stops: [], dir: 1, held: 0, pace: uniform(rng, 1.05, 1.3), carry: 0, push: false, kit: null,
  };
}

/** The shift's crew, sitting on the chairs. */
export function createPeople(seed: number, shift: Shift): PeopleState {
  const rng = { seed: (seed ^ 0x9e0913) | 0 };
  const list = crew(shift).map((id, i) => ({
    ...person(rng, id, shift, chairFront(i), { type: 'seat' as const, chair: i }, 'on'),
    sit: 1,
    until: uniform(rng, 0.1, 1) * mean(STYLE[shift].seated),
    computer: random(rng) < STYLE[shift].computer,
  }));
  return { shift, list, entering: [], out: [], handover: null, door: 0, cart: { at: 'place', trays: 0 }, queue: [], rng };
}

/** The calls for an operator that are up now. */
export function calls(p: PlantState, cfg: LineConfig): Call[] {
  const z = zones(cfg);
  const out: Call[] = [];
  const add = (id: string, { door, leaf }: { door: number; leaf: Leaf }, stop = true, comesBy?: boolean) =>
    out.push({ id, door, leaf, ...standAt(door, leaf), stop, ...(comesBy === undefined ? {} : { comesBy }) });
  p.stations.forEach((st, i) =>
    st.robots.forEach((r, k) => {
      const { id } = cfg.stations[i].robots![k];
      if (r.fault > 0) add(id, z.robots[id]);
    }),
  );
  for (const f of p.feeders) if (f.jam > 0) add(f.id, z.feeders[f.id]);
  /** Where the belt will have run on to when it is stopped now. */
  const L = trackLength(cfg.track);
  const stopsAt = (s: number) => (s + p.beltSpeed ** 2 / (2 * cfg.belt.accel)) % L;
  for (const id of Object.keys(p.alarms) as AlarmId[]) {
    if (p.alarms[id] === 0) continue;
    if (id !== 'belt') add(id, z.alarms[id]);
    // They see where the splice is once the belt has come to rest.
    else if (p.beltSpeed === 0) add(id, doorAt(cfg, p.splice));
  }
  for (const x of p.incidents.list) {
    if (!x.seen || x.stop) continue;
    const s = movingAt(p, x);
    const here = (at: { door: number; leaf: Leaf }) => at.door === x.seen!.door && at.leaf === x.seen!.leaf;
    add(incidentCall(x), x.seen, x.kind === 'jam', x.kind === 'jam' || s === null ? undefined : here(doorAt(cfg, s)) && here(doorAt(cfg, stopsAt(s))));
  }
  for (const w of p.warnings.list) if (w.state === 'accepted' && w.inspect !== null) add(checkCall(w), w, false);
  p.upkeep.machines.forEach((m, door) => {
    if (m.job) add(upkeepCall(m.job, door), { door, leaf: door % 2 ? 1 : -1 }, false);
  });
  if (p.trayLine.waiting >= cfg.trays.callAt) add('trays', z.collect, false);
  return out;
}

function freeSpot(s: PeopleState): number {
  const i = HANDOVER.findIndex((_, k) => !s.list.some((p) => p.goal.type === 'handover' && p.goal.spot === k));
  return i < 0 ? HANDOVER.length - 1 : i;
}

/**
 * A place in the airlock for someone going out, or null while it is full. The back ones first, and
 * only if nobody stands in front of them.
 */
function freeSlot(s: PeopleState): number | null {
  if (s.list.some((p) => p.push && goingOut(p.goal))) return null;
  const taken = (k: number) => s.list.some((p) => (goingOut(p.goal) && p.goal.slot === k) || away(p, AIRLOCK[k]) < 0.4);
  const i = AIRLOCK.findIndex((_, k) => !taken(k) && (k >= 2 || !taken(k + 2)));
  return i < 0 ? null : i;
}

function freeChair(s: PeopleState): number | null {
  const i = CHAIRS.findIndex((_, k) => !s.list.some((p) => (p.goal.type === 'seat' && p.goal.chair === k) || (p.sit > 0 && chairOf(p) === k) || away(p, chairFront(k)) < 0.5));
  return i < 0 ? null : i;
}

function freeBench(s: PeopleState): number | null {
  const i = BENCH_PLACES.findIndex((b, k) => !s.list.some((p) => (p.goal.type === 'bench' && p.goal.place === k) || away(p, b) < 0.5));
  return i < 0 ? null : i;
}

function goalSpot(g: Goal): Spot {
  switch (g.type) {
    case 'seat':
      return chairFront(g.chair);
    case 'handover':
      return HANDOVER[g.spot];
    case 'bench':
      return BENCH_PLACES[g.place];
    case 'exit':
    case 'errand':
      return g.slot === CART_SLOT ? CART.inAirlock : AIRLOCK[g.slot];
    case 'cart':
      return CART.stand;
    case 'kit':
      return KITS[g.kit];
    case 'hmi':
      return HMIS[g.hmi].stand;
    default:
      return { x: g.x, y: g.y };
  }
}

/** Which way they face once there: the line, the bench, the machine or whoever they're talking to. */
function goalHeading(g: Goal): number {
  switch (g.type) {
    case 'seat':
      return 0;
    case 'hmi':
      return HMIS[g.hmi].y > 0 ? -Math.PI / 2 : Math.PI / 2;
    case 'handover':
    case 'bench':
      return Math.PI;
    case 'cart':
    case 'kit':
      return -Math.PI / 2;
    case 'exit':
    case 'errand':
      return Math.PI / 2;
    default:
      return g.y > 0 ? -Math.PI / 2 : Math.PI / 2;
  }
}

function send(p: Person, goal: Goal, wait = 0, dir?: 1 | -1, lap = false): void {
  p.path = route(origin(p), goalSpot(goal), dir, lap);
  p.goal = goal;
  p.wait = wait;
  p.idle = 0;
  p.stops = [];
}

/** Back to a chair, or to stand by if they are all taken (which they are only during a handover). A kit goes back first. */
function rest(s: PeopleState, p: Person, wait = 0, dir?: 1 | -1): void {
  if (p.kit) return send(p, { type: 'kit', kit: p.kit }, wait, dir);
  const chair = freeChair(s);
  send(p, chair === null ? { type: 'handover', spot: freeSpot(s) } : { type: 'seat', chair }, wait, dir);
  p.until = uniform(s.rng, ...STYLE[p.shift].seated);
  p.computer = random(s.rng) < STYLE[p.shift].computer;
}

/** Someone may go out for a while: one at a time, and never the last one in the hall who isn't cleaning or servicing a machine. */
function mayGoOut(s: PeopleState, p: Person): boolean {
  const others = s.list.filter((q) => q !== p && q.duty === 'on' && q.goal.type !== 'errand' && q.goal.type !== 'kit' && !q.kit).length;
  return others > 0 && !s.out.length && !s.entering.length && !s.list.some((q) => goingOut(q.goal) || q.push);
}

/** What they get up for when nothing calls, as their shift does. */
function getUp(s: PeopleState, p: Person): void {
  const style = STYLE[p.shift];
  // First of all a full cart goes out, and one that was left outside is fetched back in.
  if (s.cart.at === 'place' && s.cart.trays >= CART_FULL && mayGoOut(s, p) && !s.list.some((q) => q.goal.type === 'cart' || q.carry > 0)) return send(p, { type: 'cart', job: 'fetch' });
  if (s.cart.at === 'out' && mayGoOut(s, p)) {
    const slot = freeSlot(s);
    if (slot !== null) return send(p, { type: 'errand', slot });
  }
  const pick = random(s.rng) * (style.round + style.bench + style.errand);
  if (pick < style.errand) {
    const slot = freeSlot(s);
    if (slot !== null && mayGoOut(s, p)) return send(p, { type: 'errand', slot });
  } else if (pick < style.errand + style.bench) {
    const place = freeBench(s);
    if (place !== null) {
      send(p, { type: 'bench', place });
      p.until = uniform(s.rng, ...BENCH_TIME);
      return;
    }
  }
  if (style.round <= 0) return rest(s, p);
  // A round of the line, with a look at a few machines in the order they come by.
  const dir = random(s.rng) < 0.5 ? 1 : -1;
  const n = Math.floor(uniform(s.rng, style.stops[0], style.stops[1] + 1));
  const doors = GUARD_DOORS.map((_, i) => i);
  for (let i = doors.length - 1; i >= 0; i--) if (s.list.some((q) => q.goal.type === 'look' && q.goal.door === i)) doors.splice(i, 1);
  while (doors.length > n) doors.splice(Math.floor(random(s.rng) * doors.length), 1);
  // Doors are numbered clockwise from the corner by the chairs, as `dir` 1 goes.
  if (dir < 0) doors.reverse();
  const stops = doors.map((door): AtDoor => {
    const leaf: Leaf = random(s.rng) < 0.5 ? -1 : 1;
    return { door, leaf, ...standAt(door, leaf) };
  });
  const [first, ...more] = stops;
  if (!first) {
    const chair = chairOf(p);
    send(p, { type: 'seat', chair }, 0, dir, true);
    p.until = uniform(s.rng, ...style.seated);
    p.computer = random(s.rng) < style.computer;
    return;
  }
  send(p, { type: 'look', ...first }, 0, dir);
  p.dir = dir;
  p.stops = more;
  p.until = uniform(s.rng, ...LOOK);
}

/** Someone with nothing to fix goes on with what they are at. */
function carryOn(s: PeopleState, p: Person, quiet: boolean, dt: number): void {
  const g = p.goal;
  /** Someone else is at (or on the way to) that door. */
  const taken = (door: number) => s.list.some((q) => q !== p && (q.goal.type === 'look' || q.goal.type === 'call') && q.goal.door === door);
  // Out of the way of whoever has come to fix something there, and past machines someone is at.
  if (g.type === 'look' && s.list.some((q) => q !== p && ((q.goal.type === 'call' && q.goal.door === g.door) || (q.goal.type === 'hmi' && besideHmi(q.goal.hmi, g))))) p.until = 0;
  while (p.stops.length && taken(p.stops[0].door)) p.stops.shift();
  if (!there(p) || !(g.type === 'look' || g.type === 'bench' || (g.type === 'seat' && p.sit === 1))) return;
  p.until -= dt;
  if (p.until > 0) return;
  if (g.type === 'seat') {
    if (quiet && s.handover === null) getUp(s, p);
  } else if (g.type === 'look' && p.stops.length) {
    const [next, ...more] = p.stops;
    send(p, { type: 'look', ...next }, 0, p.dir);
    p.stops = more;
    p.until = uniform(s.rng, ...LOOK);
  } else rest(s, p, 0, g.type === 'look' ? p.dir : undefined);
}

/**
 * Calls in the crew of `shift`. Anyone of it who is still here just stays; someone already on the
 * way out through the airlock goes out and comes back in with the rest. Whoever of the old shift is
 * out on an errand goes home from there.
 */
function changeShift(s: PeopleState, shift: Shift): void {
  s.shift = shift;
  s.entering = [];
  s.out = [];
  for (const id of crew(shift)) {
    const p = s.list.find((q) => q.id === id);
    if (!p || (goingOut(p.goal) && inAirlock(p))) s.entering.push({ id, duty: 'arriving' });
    else if (p.duty === 'leaving') {
      p.duty = 'arriving';
      if (goingOut(p.goal)) send(p, { type: 'handover', spot: freeSpot(s) });
    }
  }
  s.handover = HANDOVER_TIME;
}

function stepShift(s: PeopleState, shift: Shift, dt: number): void {
  if (shift !== s.shift) changeShift(s, shift);
  for (const o of s.out) {
    o.back -= dt;
    if (o.back <= 0) s.entering.push({ id: o.id, duty: 'on' });
  }
  s.out = s.out.filter((o) => o.back > 0);
  // Those waiting outside have changed and come in together, once nobody is in the airlock.
  if (s.entering.length && s.door === 0 && !s.list.some((p) => inAirlock(p) || goingOut(p.goal))) {
    // Someone who comes back in alone brings the cart, if it is out there.
    const cart = s.cart.at === 'out' && s.entering.length === 1 && s.entering[0].duty === 'on';
    s.entering.forEach(({ id, duty }, i) => {
      // Those nearest the door go first.
      const goal: Goal = { type: 'handover', spot: freeSpot(s) };
      const p = person(s.rng, id, s.shift, cart ? CART.from : AIRLOCK[AIRLOCK.length - 1 - i], goal, duty);
      p.heading = -Math.PI / 2;
      if (cart) {
        p.push = true;
        s.cart = { at: 'pushed', trays: 0 };
        send(p, { type: 'cart', job: 'park' }, 0.4);
      } else if (duty === 'on') rest(s, p, 0.4 + i * 1.3);
      else send(p, goal, 0.4 + i * 1.3);
      s.list.push(p);
    });
    s.entering = [];
  }
  if (s.handover === null) return;
  // The shifts talk once everyone has arrived; then the old one goes home.
  if (s.entering.some((e) => e.duty === 'arriving') || s.list.some((p) => p.duty === 'arriving' && (p.path.length > 0 || p.v > 0))) return;
  s.handover -= dt;
  if (s.handover > 0) return;
  s.handover = null;
  for (const p of s.list) p.duty = p.shift === s.shift ? 'on' : 'leaving';
}

/** Whoever gets to the airlock first goes furthest in, so nobody has to pass someone standing there. */
function fillAirlock(s: PeopleState): void {
  const out = s.list.flatMap((p) => (goingOut(p.goal) && !p.push && !inAirlock(p) ? [{ p, goal: p.goal, left: pathLength(p, p.path) + p.wait }] : []));
  if (out.length < 2) return;
  const slots = out.map((o) => o.goal.slot).sort((a, b) => a - b);
  out.sort((a, b) => a.left - b.left);
  out.forEach(({ p, goal }, i) => {
    if (goal.slot === slots[i]) return;
    goal.slot = slots[i];
    p.path[p.path.length - 1] = { ...AIRLOCK[slots[i]] };
  });
}

/** Seconds until someone free would be at a call. */
function arrival(p: Person, c: Call): number {
  const up = p.sit > 0 ? (p.computer ? mean(STYLE[p.shift].react) + Math.PI / SWIVEL : mean(NOTICE)) + SIT_TIME : p.goal.type === 'bench' ? mean(STYLE[p.shift].react) : 0;
  const from = origin(p);
  return up + pathLength(from, route(from, c)) / p.pace;
}

/** Someone at a door is in the way of whoever is (or wants to be) at an HMI. */
const besideHmi = (hmi: number, at: Spot) => away(HMIS[hmi].stand, at) < ELBOW_ROOM;

/** Someone at the cart, or on the way there. */
function stepCart(s: PeopleState, p: Person, dt: number): void {
  const g = p.goal;
  if (g.type !== 'cart') return;
  // Going home, they leave a cart they haven't fetched yet, and put back the one they were wheeling out.
  const leave = p.duty === 'leaving' && g.job === 'fetch';
  if (!leave) {
    if (!there(p) || Math.abs(wrapAngle(p.heading - goalHeading(g))) > 0.03) return;
    p.idle += dt;
    if (p.idle < (g.job === 'load' ? LOAD_TIME : 1)) return;
    // There is no room in the airlock for the cart and someone else.
    if (g.job === 'fetch' && s.list.some((q) => goingOut(q.goal))) return;
    if (g.job === 'load') {
      s.cart.trays += p.carry;
      p.carry = 0;
    } else {
      p.push = g.job === 'fetch';
      s.cart.at = p.push ? 'pushed' : 'place';
      if (p.push) return send(p, { type: 'errand', slot: CART_SLOT });
    }
  }
  if (p.duty === 'on') rest(s, p);
  else send(p, { type: 'handover', spot: freeSpot(s) });
}

/** Someone at the rack, or on the way there. */
function stepKit(s: PeopleState, p: Person, up: Call[], dt: number): void {
  const g = p.goal;
  if (g.type !== 'kit') return;
  const call = up.find((c) => c.id === g.call);
  const back = () => (p.duty === 'on' ? rest(s, p) : send(p, { type: 'handover', spot: freeSpot(s) }));
  // Not needed any more, or they are going home.
  if (!p.kit && (!call || p.duty === 'leaving')) return back();
  if (!there(p) || Math.abs(wrapAngle(p.heading - goalHeading(g))) > 0.03) return;
  p.idle += dt;
  if (p.idle < KIT_TIME) return;
  if (p.kit) {
    p.kit = null;
    return back();
  }
  // (Once whoever is at that door has left it.)
  if (s.list.some((q) => (q.goal.type === 'call' && q.goal.door === call!.door) || (q.goal.type === 'hmi' && besideHmi(q.goal.hmi, call!)))) return;
  p.kit = g.kit;
  send(p, { type: 'call', ...call! });
}

/** Someone at an HMI, or on the way there. */
function stepHmi(s: PeopleState, p: Person, plant: PlantState, cfg: LineConfig, dt: number): void {
  const g = p.goal;
  if (g.type !== 'hmi') return;
  const here = plant.warnings.list.filter((w) => w.hmi === g.hmi);
  const toRead = here.some((w) => w.state === 'raised');
  // Withdrawn, or someone else has answered it.
  if (!toRead && !here.some((w) => w.state === 'done')) return rest(s, p);
  if (!there(p) || Math.abs(wrapAngle(p.heading - goalHeading(g))) > 0.03) return;
  p.idle += dt;
  if (p.idle < (toRead ? READ_TIME : ANSWER_TIME)) return;
  // (Who then goes is the nearest, as for any call: as a rule whoever has just read it.)
  atHmi(plant, cfg, g.hmi);
  rest(s, p);
}

/** Who goes to the HMIs: whoever has noticed the lamp, and whoever has a warning to answer. */
function watchLamps(s: PeopleState, plant: PlantState, dt: number): void {
  const { list } = plant.warnings;
  if (!list.some((w) => w.state === 'raised' || w.state === 'done')) return;
  const glance = Math.floor(plant.t / GLANCE) !== Math.floor((plant.t - dt) / GLANCE);
  const on = (id: number | null) => s.list.find((p) => p.id === id && p.duty === 'on');
  HMIS.forEach((_, hmi) => {
    const here = list.filter((w) => w.hmi === hmi);
    if (glance && lamp(plant, hmi) === 'blink') {
      const raised = here.filter((w) => w.state === 'raised');
      const known = raised.map((w) => on(w.noticedBy)).find((p) => p && (spare(p) || p.goal.type === 'hmi'));
      const by = known ?? s.list.find((p) => spare(p) && !inAirlock(p) && notices(plant, p, hmi, GLANCE));
      if (by) for (const w of raised) w.noticedBy = by.id;
    }
    if (s.list.some((p) => p.goal.type === 'hmi' && p.goal.hmi === hmi)) return;
    if (s.list.some((p) => p.goal.type === 'call' && besideHmi(hmi, p.goal))) return;
    let who: Person | undefined;
    for (const w of here) {
      const p = w.state === 'raised' ? on(w.noticedBy) : w.state === 'done' ? on(w.by) : undefined;
      who ??= p && spare(p) ? p : undefined;
      if (w.state === 'done' && plant.t - w.doneAt! > UNANSWERED) who ??= s.list.find(spare);
    }
    if (who) send(who, { type: 'hmi', hmi }, (who.goal.type === 'bench' && there(who)) || (who.sit > 0 && who.computer) ? uniform(s.rng, ...STYLE[who.shift].react) : who.sit > 0 ? uniform(s.rng, ...NOTICE) : 0);
  });
}

/** They can go to the next stop at once. */
const spare = (p: Person) => p.duty === 'on' && !p.kit && (p.goal.type === 'seat' || p.goal.type === 'bench' || p.goal.type === 'look');

/**
 * With planned maintenance on, the crew sees to what is due: one machine at a time, when nothing else
 * waits and someone stays free for the next stop. While the line stands still it costs nothing, so
 * then they do what is due soon.
 */
function planUpkeep(s: PeopleState, p: PlantState, cfg: LineConfig, up: Call[]): void {
  const { machines, planned } = p.upkeep;
  if (!planned || !cfg.faults.enabled || s.handover !== null || machines.some((m) => m.job)) return;
  if (up.some((c) => !s.list.some((q) => q.goal.type === 'call' && q.goal.id === c.id))) return;
  if (s.list.filter(spare).length < 2) return;
  const k = p.beltSpeed === 0 || up.some((c) => c.stop) ? cfg.upkeep.early : 1;
  const { due } = STYLE[s.shift];
  orderDue(p, cfg, { clean: due.clean * k, service: due.service * k });
}

/** Sends people to calls, home, or back to their chairs. */
function assign(s: PeopleState, plant: PlantState, cfg: LineConfig, up: Call[], dt: number): void {
  const isUp = (id: string) => up.some((c) => c.id === id);
  const taken = (id: string) => s.list.some((p) => (p.goal.type === 'call' && p.goal.id === id) || (p.goal.type === 'kit' && p.goal.call === id));
  /** They have what it takes: the kit for it, or their hands free. */
  const equipped = (p: Person, c: Call) => (kitFor(c.id) ? p.kit === kitFor(c.id) : c.id !== 'trays' || !p.kit);
  s.queue = s.queue.filter((q) => isUp(q.id));
  for (const q of s.queue) q.waited += dt;
  for (const c of up) if (!s.queue.some((q) => q.id === c.id)) s.queue.push({ id: c.id, waited: 0 });
  // What has stopped goes first, then the oldest.
  const waiting = () => {
    const w = s.queue.filter((q) => !taken(q.id)).map((q) => ({ call: up.find((c) => c.id === q.id)!, late: q.waited > PATIENCE && !kitFor(q.id), waited: q.waited }));
    return [...w.filter((x) => x.call.stop), ...w.filter((x) => !x.call.stop)];
  };
  /** On the way to something that can wait, or waiting outside the door for it to come by. */
  const canTurn = (p: Person, c: Call) => c.stop && p.goal.type === 'call' && !p.goal.stop && isUp(p.goal.id) && plant.guards[p.goal.door].k === 0;
  /** Someone (else) is at that door: they take it next, or are about to leave. Or they are at the HMI beside it. */
  const claimed = (c: Call, by?: Person) =>
    s.list.some((p) => p !== by && ((p.goal.type === 'call' && p.goal.door === c.door && !canTurn(p, c)) || (p.goal.type === 'hmi' && !c.stop && besideHmi(p.goal.hmi, c))));

  /** Whoever waits at that door for something that can wait makes room for who comes to the stop. */
  const makeRoom = (c: Call, by: Person) => {
    for (const q of s.list) {
      if (q === by) continue;
      if (q.goal.type === 'hmi' && q.duty === 'on' && besideHmi(q.goal.hmi, c)) rest(s, q);
      if (q.goal.type !== 'call' || q.goal.door !== c.door || !canTurn(q, c)) continue;
      if (q.duty === 'on') rest(s, q);
      else send(q, { type: 'handover', spot: freeSpot(s) });
    }
  };

  let gone = 0;
  for (const p of s.list) {
    if (p.goal.type === 'cart') {
      stepCart(s, p, dt);
      continue;
    }
    if (p.goal.type === 'kit') {
      stepKit(s, p, up, dt);
      continue;
    }
    if (p.goal.type === 'hmi' && p.duty === 'on') {
      stepHmi(s, p, plant, cfg, dt);
      continue;
    }
    // Cleaning or looking can wait: a stop behind the same door goes first, and one that nobody else has gone to.
    const { goal: at } = p;
    const canWait = at.type === 'call' && !at.stop && at.id !== 'trays' && at.comesBy === undefined;
    const breakOff = canWait && waiting().some(({ call: c, waited }) => c.stop && (c.door === at.door ? there(p) : waited > BREAK_OFF && p.duty === 'on'));
    if (p.goal.type === 'call' && isUp(p.goal.id) && !breakOff) {
      if (p.goal.id !== 'trays') p.idle = 0;
      continue;
    }
    if (p.goal.type === 'call') {
      // Cleared. Next whatever has waited long, else the next thing behind the same door (if it is
      // behind the half that is open, it stays open); otherwise they shut the door and have a last look.
      // (Should the same thing stop again, that is a new call.)
      const { goal } = p;
      goal.id = '';
      if (p.carry > 0) {
        // With the trays in their hands they can't do anything else first.
        if (plant.guards[goal.door].k === 0) send(p, { type: 'cart', job: 'load' });
        continue;
      }
      const all = waiting();
      const urgent = all.some((w) => w.call.stop);
      const mine = p.duty === 'leaving' ? [] : all.filter((w) => !claimed(w.call, p) && equipped(p, w.call) && (w.call.stop || !urgent));
      const next = (mine.find((w) => w.late) ?? mine.find((w) => w.call.door === goal.door))?.call;
      if (next && next.door === goal.door && next.leaf === goal.leaf && next.comesBy === undefined) {
        makeRoom(next, p);
        p.goal = { type: 'call', ...next };
        continue;
      }
      if (plant.guards[goal.door].k > 0) continue;
      if (next) {
        makeRoom(next, p);
        send(p, { type: 'call', ...next });
        // The other half of the same door is a side step away.
        if (next.door === goal.door) p.path = [{ x: next.x, y: next.y }];
        continue;
      }
      p.idle += dt;
      if (p.idle < STAY) continue;
      if (p.duty !== 'leaving') rest(s, p);
    }
    if (p.push && p.duty === 'leaving' && !inAirlock(p)) {
      send(p, { type: 'cart', job: 'park' });
      continue;
    }
    if (p.duty === 'leaving' && p.kit) {
      send(p, { type: 'kit', kit: p.kit });
      continue;
    }
    if (p.duty === 'leaving' && p.goal.type === 'errand') p.goal = { type: 'exit', slot: p.goal.slot };
    if (p.duty === 'leaving' && p.goal.type !== 'exit') {
      const slot = freeSlot(s);
      if (slot !== null) send(p, { type: 'exit', slot }, gone++ * 1.2);
      // The airlock is full: out of the way at the machine, and wait by the chairs.
      else if (p.goal.type === 'call') send(p, { type: 'handover', spot: freeSpot(s) });
    }
    // From the handover to a chair, once those going home are out of the way.
    if (p.duty === 'on' && p.goal.type === 'handover' && !s.list.some((q) => q.goal.type === 'exit' && q.y < 5.7) && freeChair(s) !== null) rest(s, p);
    if (p.duty === 'on') carryOn(s, p, up.every((c) => kitFor(c.id)), dt);
  }
  fillAirlock(s);
  for (const { call } of waiting()) {
    if (claimed(call)) continue;
    // Only whoever has the kit for it already, if anyone does; else someone fetches it.
    const kit = kitFor(call.id);
    const holder = kit && s.list.find((p) => p.kit === kit);
    if (kit && !holder && s.list.some((p) => p.goal.type === 'kit' && p.goal.kit === kit)) continue;
    const free = s.list.filter((p) => {
      if (kit ? (holder ? p !== holder : p.kit) : !equipped(p, call)) return false;
      if (p.goal.type === 'kit' && !(p.kit && p.kit === kit) && !call.stop) return false;
      if (p.goal.type === 'hmi' && !call.stop) return false;
      if (p.duty !== 'on' || p.goal.type === 'cart' || p.push || p.carry > 0 || (goingOut(p.goal) && inAirlock(p))) return false;
      return p.goal.type !== 'call' || canTurn(p, call) || (plant.guards[p.goal.door].k === 0 && !isUp(p.goal.id));
    });
    if (!free.length) {
      if (kit || call.id === 'trays') continue;
      break;
    }
    const p = free.map((q) => ({ q, t: arrival(q, call) })).reduce((a, b) => (b.t < a.t ? b : a)).q;
    // What they do on their own waits until someone stays free for the next stop.
    if (kit && plant.upkeep.machines[call.door].planned && !s.list.some((q) => q !== p && spare(q))) continue;
    if (!kit || holder) makeRoom(call, p);
    const busy = p.sit > 0 ? p.computer : p.goal.type === 'bench' && there(p);
    send(p, kit && !holder ? { type: 'kit', kit, call: call.id } : { type: 'call', ...call }, busy ? uniform(s.rng, ...STYLE[p.shift].react) : p.sit > 0 ? uniform(s.rng, ...NOTICE) : 0);
  }
}

/** Whether `q` is just in front of `p`, who is going in direction `dir`. */
function inWay(p: Person, dir: number, q: Person): boolean {
  const [dx, dy] = [q.x - p.x, q.y - p.y];
  const ahead = dx * Math.cos(dir) + dy * Math.sin(dir);
  return ahead > 0 && ahead < 0.95 && Math.abs(dy * Math.cos(dir) - dx * Math.sin(dir)) < 0.5;
}

/**
 * Whether `p` has to wait for someone in the way, walking ahead or crossing. If both are in each
 * other's way, one of them goes first. People coming the other way pass in their own lane.
 */
function blocked(s: PeopleState, p: Person, dir: number): boolean {
  return s.list.some((q) => q !== p && q.path.length > 0 && q.wait <= 0 && q.sit === 0 && inWay(p, dir, q) && (q.id < p.id || !inWay(q, q.heading, p)));
}

/** Turns toward a heading and returns how far there is left to go. */
function turn(p: Person, to: number, rate: number, dt: number): number {
  const off = wrapAngle(to - p.heading);
  const step = Math.sign(off) * Math.min(Math.abs(off), rate * dt);
  p.heading = wrapAngle(p.heading + step);
  return Math.abs(off - step);
}

/** Swivels the chair (the feet go round with it). Returns how far there is left to go. */
function swivel(p: Person, to: number, dt: number): number {
  const c = CHAIRS[chairOf(p)];
  const left = turn(p, to, SWIVEL, dt);
  p.x = c.x + SIT.back * Math.cos(p.heading);
  p.y = c.y + SIT.back * Math.sin(p.heading);
  return left;
}

/** Turning on the spot takes small steps. */
function turnStanding(p: Person, to: number, dt: number): number {
  const before = p.heading;
  const left = turn(p, to, TURN, dt);
  if (p.v < 0.2) p.walked += Math.abs(wrapAngle(p.heading - before)) * 0.22;
  return left;
}

function move(s: PeopleState, p: Person, dt: number): void {
  if (p.wait > 0) {
    p.wait -= dt;
    return;
  }
  if (p.path.length === 0) {
    if (p.sit === 1) {
      // To the computer and back; facing the others during a handover.
      swivel(p, p.computer && p.duty === 'on' && s.handover === null ? Math.PI : 0, dt);
      return;
    }
    const off = turnStanding(p, goalHeading(p.goal), dt);
    if (off <= 0.02 && p.goal.type === 'seat') p.sit = Math.min(1, p.sit + dt / SIT_TIME);
    return;
  }
  if (p.sit > 0) {
    if (p.sit === 1 && p.heading !== 0) swivel(p, 0, dt);
    else p.sit = Math.max(0, p.sit - dt / SIT_TIME);
    return;
  }
  const next = p.path[0];
  const dir = Math.atan2(next.y - p.y, next.x - p.x);
  const off = turnStanding(p, dir, dt);
  const left = pathLength(p, p.path);
  // Slow down to stop at the end, turn before walking, and wait for the door and for others.
  let target = Math.min(p.pace, Math.sqrt(2 * ACCEL * left) + 0.05);
  if (off > 0.9) target = 0;
  else if (off > 0.35) target = Math.min(target, 0.5);
  const toDoor = DOOR.wall - p.y;
  const throughDoor = Math.abs(p.x - DOOR.x) < 1 && Math.abs(toDoor) < 1.15 && p.path.some((q) => q.y > DOOR.wall !== inAirlock(p));
  if (throughDoor && Math.abs(toDoor) > 0.4 && s.door < 0.95) target = 0;
  // Never for long, so nobody gets stuck.
  const held = p.held < MAX_HELD && blocked(s, p, dir);
  if (held) target = 0;
  p.held = held ? p.held + dt : p.v > 0.5 ? 0 : p.held;
  p.v = target > p.v ? Math.min(target, p.v + ACCEL * dt) : Math.max(target, p.v - 2 * ACCEL * dt);
  let step = p.v * dt;
  p.walked += step;
  while (step > 0 && p.path.length) {
    const q = p.path[0];
    const d = away(p, q);
    if (d > step) {
      p.x += ((q.x - p.x) / d) * step;
      p.y += ((q.y - p.y) / d) * step;
      break;
    }
    step -= d;
    p.x = q.x;
    p.y = q.y;
    p.path.shift();
  }
  if (p.path.length === 0) p.v = 0;
}

/** The airlock door, and who has gone out through it. */
function stepDoor(s: PeopleState, dt: number): void {
  // Opens for anyone coming up to it or on the way through, and shuts once they are clear of it.
  const wanted = s.list.some(
    (p) => p.path.length > 0 && p.wait <= 0.4 && Math.abs(p.x - DOOR.x) < 1.2 && Math.abs(p.y - DOOR.wall) < 1.9 && (inAirlock(p) || p.y > DOOR.wall - 0.7 || goingOut(p.goal)),
  );
  s.door = Math.min(1, Math.max(0, s.door + (wanted ? dt : -dt) / DOOR_TIME));
  if (s.door > 0) return;
  // Behind the shut door, people going out are gone: home, or on an errand.
  const gone = s.list.filter((p) => goingOut(p.goal) && p.path.length === 0 && inAirlock(p));
  if (!gone.length) return;
  s.list = s.list.filter((p) => !gone.includes(p));
  if (gone.some((p) => p.push)) s.cart = { at: 'out', trays: 0 };
  for (const p of gone) if (p.goal.type === 'errand' && p.shift === s.shift && !s.entering.some((e) => e.id === p.id)) s.out.push({ id: p.id, back: uniform(s.rng, ...ERRAND) });
}

/**
 * The guard doors: the operator at a call slides its half open, works while it is open, and shuts it
 * again when done. `PlantState.attended` is what they have their hands on. For something that goes
 * round with the belt they wait until it is there, and hold the belt while they take it.
 */
function stepGuards(s: PeopleState, plant: PlantState, cfg: LineConfig, up: Call[], dt: number): void {
  plant.attended = [];
  plant.beltHeld = false;
  plant.guards.forEach((g, door) => {
    const p = s.list.find((q) => q.goal.type === 'call' && q.goal.door === door && there(q));
    const goal = p?.goal.type === 'call' ? p.goal : null;
    const call = goal && up.find((c) => c.id === goal.id);
    const open = !!p && !!call && Math.abs(wrapAngle(p.heading - goalHeading(goal))) < 0.03 && (g.k === 0 ? call.comesBy !== false : g.leaf === goal.leaf);
    if (open && g.k === 0) g.leaf = goal.leaf;
    if (!open && g.k === 1 && g.call) {
      leaveDoor(plant, cfg, door, g.leaf, g.call);
      delete g.call;
    }
    g.k = Math.min(1, Math.max(0, g.k + (open ? dt : -dt) / GUARD_TIME));
    if (open && call.comesBy !== undefined) plant.beltHeld = true;
    if (open && g.k === 1) {
      plant.attended.push(goal.id);
      for (const w of plant.warnings.list) if (isFor(plant, w, goal.id)) w.by = p.id;
      g.call = goal.id;
      if (goal.id === 'trays') {
        p.idle += dt;
        if (p.idle >= cfg.trays.collect) {
          p.carry = plant.trayLine.waiting;
          plant.trayLine.waiting = 0;
          plant.trayLine.odd = [];
        }
      }
    }
    if (p) p.act = g.k === 1 && open ? (kitFor(goal!.id) === 'clean' ? 'wipe' : 'work') : g.k > 0 ? 'door' : 'read';
  });
}

function stepActs(s: PeopleState): void {
  for (const p of s.list) {
    const g = p.goal;
    if (p.push) p.act = 'push';
    else if (g.type === 'kit') p.act = there(p) ? 'work' : 'none';
    else if (p.carry > 0 && g.type === 'cart') p.act = there(p) ? 'work' : 'carry';
    else if (p.path.length > 0 && p.sit === 0) p.act = 'none';
    else if (p.sit > 0) p.act = p.sit === 1 && Math.abs(wrapAngle(p.heading - Math.PI)) < 0.2 ? 'type' : 'read';
    else if (g.type !== 'call') p.act = !there(p) ? 'none' : g.type === 'bench' ? 'work' : g.type === 'look' ? 'read' : g.type === 'hmi' ? 'touch' : 'none';
  }
}

export function stepPeople(s: PeopleState, p: PlantState, cfg: LineConfig, shift: Shift, dt: number): void {
  // The trays stay on the stack while the cart is away or someone is at it.
  const cart = s.cart.at === 'place' && !s.list.some((q) => q.goal.type === 'cart');
  const up = calls(p, cfg).filter((c) => c.id !== 'trays' || cart || s.list.some((q) => q.goal.type === 'call' && q.goal.id === 'trays'));
  for (const q of s.list) if (q.goal.type === 'look' && there(q)) noticeAt(p, cfg, q.goal.door);
  stepShift(s, shift, dt);
  planUpkeep(s, p, cfg, up);
  assign(s, p, cfg, up, dt);
  watchLamps(s, p, dt);
  for (const q of s.list) move(s, q, dt);
  stepDoor(s, dt);
  stepGuards(s, p, cfg, up, dt);
  stepActs(s);
}
