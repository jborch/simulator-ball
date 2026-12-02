// The operators in the hall. Each shift has its own crew: they come in through the airlock, take
// over from the shift before, sit on the chairs when nothing is wrong, walk round the line now and
// then, and go to a station that calls for an operator. Then they go home through the airlock.
//
// A stop (robot fault, feeder jam, sub-line alarm) is only worked off while an operator stands at it:
// `PlantState.attended` lists what they have their hands on. So it lasts longer the further away the
// nearest free operator is, and longest when they are all busy. One operator does one thing at a time.
import type { LineConfig } from './config';
import { cells } from './cells';
import { AIRLOCK, CHAIRS, DOOR, HANDOVER, SIT, type Spot, pathLength, route } from './floor';
import { type RngState, random, uniform } from './rng';
import { pose } from './track';
import { type AlarmId, type PlantState, SHIFTS, type Shift, type SimState } from './types';

/** When each shift starts (local hour) and how many work it. */
export const SHIFT: Record<Shift, { from: number; to: number; crew: number }> = {
  day: { from: 6, to: 14, crew: 3 },
  evening: { from: 14, to: 22, crew: 3 },
  night: { from: 22, to: 6, crew: 2 },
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

type Goal =
  | { type: 'seat'; chair: number }
  | { type: 'handover'; spot: number }
  | { type: 'call'; id: string; x: number; y: number }
  | { type: 'exit'; slot: number };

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
  /** At work at a station, reading the alarm on the handheld HMI. */
  working: boolean;
  goal: Goal;
  path: Spot[];
  /** Seconds before they set off (time to notice a call, or to get up one after another). */
  wait: number;
  /** Seconds spent at the station since its call was cleared. */
  idle: number;
  /** Seconds they have been waiting for someone in the way. */
  held: number;
  /** Own walking pace (m/s). */
  pace: number;
}

export interface PeopleState {
  /** The shift whose crew is, or is taking over, on the line. */
  shift: Shift;
  list: Person[];
  /** Crew still to come in through the airlock. */
  expected: number[];
  /** Seconds left of the talk between the shifts; null when no handover is going on. */
  handover: number | null;
  /** Airlock door: 0 shut, 1 open. */
  door: number;
  /** Calls that are up, oldest first, and for how long (s). */
  queue: { id: string; waited: number }[];
  /** Seconds until someone sets off round the line. */
  nextRound: number;
  rng: RngState;
}

const ACCEL = 2.2;
/** Turning speed (rad/s). */
const TURN = 3.6;
const DOOR_TIME = 1.1;
const SIT_TIME = 1.5;
const HANDOVER_TIME = 14;
/** How long someone stays at a station after its call has been cleared (s). */
const STAY = 3;
/** Between rounds of the line (s). */
const ROUND: [number, number] = [50, 110];
/** Longest wait for someone in the way (s). */
const MAX_HELD = 4;
/** A call that has waited this long (s) goes before nearer ones. */
const PATIENCE = 45;
/** Calls this close together are left to one operator, who takes them one after the other. */
const SAME_PLACE = 0.9;

/** Cell at which each feeder and sub-line alarm is attended. */
const FEEDER_CELL: Record<string, string> = { bodies: 'UN01', springs: 'UN01', bases: 'EM13', housings: 'UN02' };
const ALARM_CELL: Record<AlarmId, string> = { dialJam: 'UN02', labelRoll: 'UN02', orienter: 'EM13', destacker: 'EM61' };

const wrapAngle = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
const away = (p: Spot, q: Spot) => Math.hypot(p.x - q.x, p.y - q.y);
const inAirlock = (p: Spot) => p.y > DOOR.wall;

/** The ids of a shift's crew. */
export function crew(shift: Shift): number[] {
  const first = SHIFTS.slice(0, SHIFTS.indexOf(shift)).reduce((n, s) => n + SHIFT[s].crew, 1);
  return Array.from({ length: SHIFT[shift].crew }, (_, i) => first + i);
}

/** Where the feet are before sitting down on (or after getting up from) a chair. */
const chairFront = (i: number): Spot => ({ x: CHAIRS[i].x + SIT.back, y: CHAIRS[i].y });

function person(rng: RngState, id: number, shift: Shift, at: Spot, goal: Goal, duty: Person['duty']): Person {
  return { id, shift, duty, x: at.x, y: at.y, heading: 0, v: 0, walked: 0, sit: 0, working: false, goal, path: [], wait: 0, idle: 0, held: 0, pace: uniform(rng, 1.05, 1.3) };
}

/** The shift's crew, sitting on the chairs. */
export function createPeople(seed: number, shift: Shift): PeopleState {
  const rng = { seed: (seed ^ 0x9e0913) | 0 };
  const list = crew(shift).map((id, i) => ({ ...person(rng, id, shift, chairFront(i), { type: 'seat' as const, chair: i }, 'on'), sit: 1 }));
  return { shift, list, expected: [], handover: null, door: 0, queue: [], nextRound: uniform(rng, 10, 40), rng };
}

/** Where an operator stands at a machine: outside its guard, at `x` along the line. */
function outside(x: number, above: boolean): Spot {
  const cell = cells.find((c) => c.z < 0 === above && Math.abs(x - c.x) <= c.w / 2);
  const out = cell ? Math.abs(cell.z) + cell.d / 2 + 0.6 : 1.9;
  return { x, y: above ? out : -out };
}

export interface Call {
  /** The robot, feeder or sub-line alarm that has stopped. */
  id: string;
  /** Where an operator stands to clear it. */
  x: number;
  y: number;
}

/** The calls for an operator that are up now. */
export function calls(p: PlantState, cfg: LineConfig): Call[] {
  const out: Call[] = [];
  const atCell = (id: string, cellId: string) => {
    const c = cells.find((k) => k.id === cellId)!;
    out.push({ id, ...outside(c.x, c.z < 0) });
  };
  p.stations.forEach((st, i) => {
    st.robots.forEach((r, k) => {
      if (r.fault <= 0) return;
      const at = pose(cfg.track, cfg.stations[i].s);
      out.push({ id: cfg.stations[i].robots![k].id, ...outside(at.x, at.y > 0) });
    });
  });
  for (const f of p.feeders) if (f.jam > 0) atCell(f.id, FEEDER_CELL[f.id]);
  for (const id of Object.keys(p.alarms) as AlarmId[]) if (p.alarms[id] > 0) atCell(id, ALARM_CELL[id]);
  return out;
}

function freeSpot(s: PeopleState): number {
  const i = HANDOVER.findIndex((_, k) => !s.list.some((p) => p.goal.type === 'handover' && p.goal.spot === k));
  return i < 0 ? HANDOVER.length - 1 : i;
}

/**
 * A place in the airlock for someone going home, or null while it is full. The back ones first, and
 * only if nobody stands in front of them.
 */
function freeSlot(s: PeopleState): number | null {
  const taken = (k: number) => s.list.some((p) => (p.goal.type === 'exit' && p.goal.slot === k) || away(p, AIRLOCK[k]) < 0.4);
  const i = AIRLOCK.findIndex((_, k) => !taken(k) && (k >= 2 || !taken(k + 2)));
  return i < 0 ? null : i;
}

function freeChair(s: PeopleState): number | null {
  const i = CHAIRS.findIndex((_, k) => !s.list.some((p) => (p.goal.type === 'seat' && p.goal.chair === k) || away(p, chairFront(k)) < 0.5));
  return i < 0 ? null : i;
}

function goalSpot(g: Goal): Spot {
  return g.type === 'seat' ? chairFront(g.chair) : g.type === 'handover' ? HANDOVER[g.spot] : g.type === 'exit' ? AIRLOCK[g.slot] : g;
}

/** Which way they face once there: the line, or whoever they're talking to. */
function goalHeading(g: Goal): number {
  return g.type === 'seat' ? 0 : g.type === 'handover' ? Math.PI : g.type === 'call' ? (g.y > 0 ? -Math.PI / 2 : Math.PI / 2) : Math.PI / 2;
}

function send(p: Person, goal: Goal, wait = 0, lap?: 1 | -1): void {
  p.goal = goal;
  p.wait = wait;
  p.idle = 0;
  p.path = route(p, goalSpot(goal), lap);
}

/** Whoever gets to the airlock first goes furthest in, so nobody has to pass someone standing there. */
function fillAirlock(s: PeopleState): void {
  const out = s.list.flatMap((p) => (p.goal.type === 'exit' && !inAirlock(p) ? [{ p, goal: p.goal, left: pathLength(p, p.path) + p.wait }] : []));
  if (out.length < 2) return;
  const slots = out.map((o) => o.goal.slot).sort((a, b) => a - b);
  out.sort((a, b) => a.left - b.left);
  out.forEach(({ p, goal }, i) => {
    if (goal.slot === slots[i]) return;
    goal.slot = slots[i];
    p.path[p.path.length - 1] = { ...AIRLOCK[slots[i]] };
  });
}

/** Back to a chair, or to stand by if they are all taken (which they are only during a handover). */
function rest(s: PeopleState, p: Person): void {
  const chair = freeChair(s);
  send(p, chair === null ? { type: 'handover', spot: freeSpot(s) } : { type: 'seat', chair });
}

/**
 * Calls in the crew of `shift`. Anyone of it who is still here just stays; someone already on the
 * way out through the airlock goes out and comes back in with the rest.
 */
function changeShift(s: PeopleState, shift: Shift): void {
  s.shift = shift;
  s.expected = [];
  for (const id of crew(shift)) {
    const p = s.list.find((q) => q.id === id);
    if (!p || (p.goal.type === 'exit' && inAirlock(p))) s.expected.push(id);
    else if (p.duty === 'leaving') {
      p.duty = 'arriving';
      if (p.goal.type === 'exit') send(p, { type: 'handover', spot: freeSpot(s) });
    }
  }
  s.handover = HANDOVER_TIME;
}

function stepShift(s: PeopleState, shift: Shift, dt: number): void {
  if (shift !== s.shift) changeShift(s, shift);
  // The new crew has changed and comes in together, once nobody is in the airlock.
  if (s.expected.length && s.door === 0 && !s.list.some((p) => inAirlock(p) || p.goal.type === 'exit')) {
    s.expected.forEach((id, i) => {
      // Those nearest the door go first.
      const goal: Goal = { type: 'handover', spot: freeSpot(s) };
      const p = person(s.rng, id, s.shift, AIRLOCK[AIRLOCK.length - 1 - i], goal, 'arriving');
      p.heading = -Math.PI / 2;
      send(p, goal, 0.4 + i * 1.3);
      s.list.push(p);
    });
    s.expected = [];
  }
  if (s.handover === null) return;
  // The shifts talk once everyone has arrived; then the old one goes home.
  if (s.expected.length || s.list.some((p) => p.duty === 'arriving' && (p.path.length > 0 || p.v > 0))) return;
  s.handover -= dt;
  if (s.handover > 0) return;
  s.handover = null;
  for (const p of s.list) p.duty = p.shift === s.shift ? 'on' : 'leaving';
  s.nextRound = uniform(s.rng, ...ROUND);
}

/** Sends people to calls, home, round the line or back to their chairs. */
function assign(s: PeopleState, up: Call[], dt: number): void {
  const isUp = (id: string) => up.some((c) => c.id === id);
  const taken = (id: string) => s.list.some((p) => p.goal.type === 'call' && p.goal.id === id);
  s.queue = s.queue.filter((q) => isUp(q.id));
  for (const q of s.queue) q.waited += dt;
  for (const c of up) if (!s.queue.some((q) => q.id === c.id)) s.queue.push({ id: c.id, waited: 0 });
  const waiting = () => s.queue.filter((q) => !taken(q.id)).map((q) => ({ ...up.find((c) => c.id === q.id)!, late: q.waited > PATIENCE }));
  /** Someone (else) is at that machine: they take it next, or are about to leave. */
  const claimed = (c: Call, by?: Person) => s.list.some((p) => p !== by && p.goal.type === 'call' && away(p.goal, c) < SAME_PLACE);

  let gone = 0;
  for (const p of s.list) {
    if (p.goal.type === 'call' && isUp(p.goal.id)) {
      p.idle = 0;
      continue;
    }
    if (p.goal.type === 'call') {
      // Cleared. Next whatever has waited long, else the next thing at the same machine (a side step
      // away); otherwise a last look.
      p.working = false;
      const { goal } = p;
      const left = p.duty === 'leaving' ? [] : waiting();
      const mine = left.filter((c) => !claimed(c, p));
      const next = mine.find((c) => c.late) ?? mine.find((c) => away(c, goal) < SAME_PLACE);
      if (next) {
        const to: Goal = { type: 'call', id: next.id, x: next.x, y: next.y };
        const near = away(next, goal) < SAME_PLACE;
        send(p, to);
        if (near) p.path = away(p, next) > 0.01 ? [{ x: next.x, y: next.y }] : [];
        continue;
      }
      p.idle += dt;
      if (p.idle < STAY) continue;
      if (p.duty !== 'leaving') rest(s, p);
    }
    if (p.duty === 'leaving' && p.goal.type !== 'exit') {
      const slot = freeSlot(s);
      if (slot !== null) send(p, { type: 'exit', slot }, gone++ * 1.2);
      // The airlock is full: out of the way at the machine, and wait by the chairs.
      else if (p.goal.type === 'call') send(p, { type: 'handover', spot: freeSpot(s) });
    }
    // From the handover to a chair, once those going home are out of the way.
    if (p.duty === 'on' && p.goal.type === 'handover' && !s.list.some((q) => q.goal.type === 'exit' && q.y < 5.7) && freeChair(s) !== null) rest(s, p);
  }
  fillAirlock(s);
  for (const c of waiting()) {
    if (claimed(c)) continue;
    const free = s.list.filter((p) => p.duty === 'on' && !(p.goal.type === 'call' && isUp(p.goal.id)));
    if (!free.length) break;
    const far = (p: Person) => pathLength(p, route(p, c));
    const p = free.reduce((a, b) => (far(b) < far(a) ? b : a));
    // Someone sitting takes a moment to notice.
    send(p, { type: 'call', id: c.id, x: c.x, y: c.y }, p.sit > 0 ? uniform(s.rng, 0.6, 2) : 0);
  }
  // A round of the line when nothing is wrong.
  if (s.handover !== null || (s.nextRound -= dt) > 0) return;
  const seated = s.list.filter((p) => p.duty === 'on' && p.goal.type === 'seat' && p.sit === 1);
  if (!seated.length || up.length) return;
  const p = seated[Math.floor(random(s.rng) * seated.length)];
  send(p, p.goal, 0, random(s.rng) < 0.5 ? 1 : -1);
  s.nextRound = uniform(s.rng, ...ROUND);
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

function turn(p: Person, to: number, dt: number): number {
  const off = wrapAngle(to - p.heading);
  const step = Math.sign(off) * Math.min(Math.abs(off), TURN * dt);
  p.heading = wrapAngle(p.heading + step);
  // Turning on the spot takes small steps.
  if (p.v < 0.2) p.walked += Math.abs(step) * 0.22;
  return Math.abs(off - step);
}

function move(s: PeopleState, p: Person, dt: number): void {
  if (p.wait > 0) {
    p.wait -= dt;
    return;
  }
  if (p.path.length === 0) {
    const off = turn(p, goalHeading(p.goal), dt);
    if (off > 0.02) return;
    if (p.goal.type === 'seat') p.sit = Math.min(1, p.sit + dt / SIT_TIME);
    p.working = p.goal.type === 'call' && p.idle === 0;
    return;
  }
  p.working = false;
  if (p.sit > 0) {
    p.sit = Math.max(0, p.sit - dt / SIT_TIME);
    return;
  }
  const next = p.path[0];
  const dir = Math.atan2(next.y - p.y, next.x - p.x);
  const off = turn(p, dir, dt);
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

function stepDoor(s: PeopleState, dt: number): void {
  // Opens for anyone coming up to it or on the way through, and shuts once they are clear of it.
  const wanted = s.list.some((p) => p.path.length > 0 && p.wait <= 0.4 && Math.abs(p.x - DOOR.x) < 1.2 && Math.abs(p.y - DOOR.wall) < 1.9 && (inAirlock(p) || p.y > DOOR.wall - 0.7 || p.goal.type === 'exit'));
  s.door = Math.min(1, Math.max(0, s.door + (wanted ? dt : -dt) / DOOR_TIME));
  if (s.door > 0) return;
  // Behind the shut door, people going home are gone.
  s.list = s.list.filter((p) => !(p.goal.type === 'exit' && p.path.length === 0 && inAirlock(p)));
}

export function stepPeople(s: PeopleState, p: PlantState, cfg: LineConfig, shift: Shift, dt: number): void {
  stepShift(s, shift, dt);
  assign(s, calls(p, cfg), dt);
  for (const q of s.list) move(s, q, dt);
  stepDoor(s, dt);
  p.attended = s.list.flatMap((q) => (q.working && q.goal.type === 'call' ? [q.goal.id] : []));
}
