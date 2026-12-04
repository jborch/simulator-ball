import { describe, expect, test } from 'vitest';
import { GUARD_DOORS, HMIS } from './guards';
import { Simulation } from './simulation';
import { sendTo, steadyConfig } from './testing';
import type { Shift, SimEvent } from './types';
import { MAX_OPEN, type Warning, checkCall, cleaned, noticing, places } from './warnings';

function sim(shift: Shift = 'night', seed = 8): Simulation {
  const s = new Simulation({ seed, cfg: steadyConfig(), epochMs: Date.UTC(2026, 10, 20, 8), shift });
  // They sit facing the line until something calls.
  for (const p of s.state.people.list) Object.assign(p, { until: 1e9, computer: false, heading: 0 });
  s.command({ type: 'start' });
  s.advance(60);
  s.drainEvents();
  return s;
}
const list = (s: Simulation) => s.state.plant.warnings.list;
const machine = (s: Simulation, door: number) => s.state.plant.upkeep.machines[door];
const people = (s: Simulation) => s.state.people.list;
const codes = (events: SimEvent[]) => events.flatMap((e) => (e.kind === 'station' ? [e.code] : []));
function until(s: Simulation, done: () => boolean, limit: number, step = 0.1): boolean {
  for (let t = 0; t < limit; t += step) {
    if (done()) return true;
    s.advance(step);
  }
  return done();
}
function warn(s: Simulation, station: string, command: Warning['command'] = 'check', message?: string): Warning {
  expect(s.command({ type: 'warn', command, station, ...(message ? { message } : {}) })).toBe(true);
  return list(s).at(-1)!;
}
const lamps = (s: Simulation) => s.frame().warnings.lamps;

describe('camera warnings', { timeout: 120_000 }, () => {
  test('every station can be warned about, and shows on the HMI on its side of the line', () => {
    const s = sim();
    expect(places(s.cfg).map((p) => p.id)).toEqual(expect.arrayContaining(['EM00', 'EM10', 'EM11', 'EM13', 'EM14A', 'EM31', 'EM40', 'EM60', 'EM61', 'R1']));
    for (const p of places(s.cfg)) {
      const w = warn(s, p.id);
      expect(Math.sign(HMIS[w.hmi].y)).toBe(Math.sign(GUARD_DOORS[w.door].y));
      expect(s.command({ type: 'cancelWarning', id: w.id })).toBe(true);
    }
    expect(s.command({ type: 'warn', command: 'check', station: 'nowhere' })).toBe(false);
    expect(lamps(s)).toEqual(['off', 'off']);
  });

  test('a right one: the lamp is noticed, someone reads it, fixes it before it stops anything, and answers', () => {
    const s = sim();
    s.command({ type: 'incident', kind: 'looseHose', station: 'EM40', seconds: 3600 });
    s.state.plant.incidents.list[0].k = 0.4;
    const w = warn(s, 'EM40', 'check', 'Hose hanging low');
    expect(lamps(s)).toEqual(['blink', 'off']);
    // Nobody is called, and nothing stands still, until it has been read.
    const seen: string[] = [];
    expect(
      until(
        s,
        () => {
          const at = people(s).find((p) => p.goal.type === 'hmi' && p.act === 'touch');
          const now = `${w.state}${at ? ' at the HMI' : ''}`;
          if (seen.at(-1) !== now) seen.push(now);
          if (w.state === 'raised') expect(s.state.plant.guards.every((g) => g.k === 0)).toBe(true);
          return w.state === 'closed';
        },
        300,
      ),
    ).toBe(true);
    expect(seen).toEqual(['raised', 'raised at the HMI', 'accepted', 'done', 'done at the HMI', 'closed']);
    expect(w).toMatchObject({ result: 'fixed', note: 'Air hose working loose on a robot' });
    expect(w.worked).toBeGreaterThan(15);
    expect(s.state.plant.incidents).toMatchObject({ stops: 0, averted: 1 });
    expect(lamps(s)).toEqual(['off', 'off']);
    s.advance(0.1);
    const events = s.drainEvents();
    expect(codes(events)).toEqual(['warningRaised', 'warningAccepted', 'warningFixed']);
    expect(events.flatMap((e) => (e.kind === 'station' ? [e.message] : []))[0]).toBe('Check EM40: Hose hanging low');
  });

  test('a false one costs a look inside, with the machine standing still', () => {
    const s = sim();
    const w = warn(s, 'EM15');
    let open = 0;
    expect(until(s, () => ((open += s.state.plant.guards[w.door].k > 0 ? 0.1 : 0), w.state === 'closed'), 300)).toBe(true);
    expect(w).toMatchObject({ result: 'nothingFound', note: 'Nothing wrong' });
    expect(open).toBeGreaterThan(30);
    expect(open).toBeLessThan(60);
    expect(s.state.plant.warnings.count).toEqual({ fixed: 0, nothingFound: 1, stopped: 0, cancelled: 0 });
  });

  test('one that comes too late is answered so, without opening the door again', () => {
    const s = sim();
    s.command({ type: 'incident', kind: 'crookedPart', station: 'EM40', seconds: 3600 });
    const inc = s.state.plant.incidents.list[0];
    const w = warn(s, 'EM40');
    for (const p of people(s)) Object.assign(p, { computer: true });
    inc.k = 1;
    expect(until(s, () => !!inc.stop, 30)).toBe(true);
    expect(until(s, () => w.state === 'closed', 600)).toBe(true);
    expect(w.result).toBe('stopped');
    expect(w.inspect).toBeNull();
  });

  test('what goes round with the belt is still what they look for when it has moved on', () => {
    const s = sim();
    s.cfg.incidents.strike.droppedPart = 0;
    s.command({ type: 'incident', kind: 'droppedPart', station: 'EM11' });
    const w = warn(s, 'EM11');
    expect(w.about).toHaveLength(1);
    expect(until(s, () => w.state === 'closed', 400)).toBe(true);
    expect(w.result).toBe('fixed');
  });

  test('a machine is cleaned on request; the answer says whether it was needed', () => {
    for (const [dirt, result] of [[0.8, 'fixed'], [0.05, 'nothingFound']] as const) {
      const s = sim('evening');
      const w = warn(s, 'EM40', 'clean');
      s.state.plant.upkeep.machines[w.door].dirt = dirt;
      expect(until(s, () => w.state === 'closed', 500)).toBe(true);
      expect(w.result).toBe(result);
      expect(s.state.plant.upkeep.machines[w.door]).toMatchObject({ job: null });
      expect(s.state.plant.upkeep.machines[w.door].dirt).toBeLessThan(0.02);
    }
  });

  test('a clean waits for a service already going on there, and is done after it', () => {
    const s = sim('evening');
    s.command({ type: 'maintain', door: 'DOOR5', job: 'service' });
    expect(until(s, () => s.state.plant.attended.includes('service-4'), 120)).toBe(true);
    const w = warn(s, 'EM40', 'clean');
    s.state.plant.upkeep.machines[4].dirt = 0.7;
    expect(until(s, () => w.state === 'closed', 700)).toBe(true);
    expect(w.result).toBe('fixed');
    expect(codes(s.drainEvents()).filter((c) => c.endsWith('Done'))).toEqual(['serviceDone', 'cleaningDone']);
  });

  test('the same warning again is the one that is open; only so many at a time; withdrawn only until accepted', () => {
    const s = sim();
    const w = warn(s, 'EM40');
    warn(s, 'EM40');
    expect(list(s)).toHaveLength(1);
    expect(until(s, () => w.state === 'accepted', 120)).toBe(true);
    expect(s.command({ type: 'cancelWarning', id: w.id })).toBe(false);
    for (const p of places(s.cfg)) s.command({ type: 'warn', command: 'check', station: p.id });
    for (const p of places(s.cfg)) s.command({ type: 'warn', command: 'clean', station: p.id });
    expect(list(s)).toHaveLength(MAX_OPEN);
  });

  test('if it is withdrawn while they walk over, they turn back', () => {
    const s = sim();
    const w = warn(s, 'EM40');
    expect(until(s, () => people(s).some((p) => p.goal.type === 'hmi' && p.path.length > 0), 60)).toBe(true);
    s.command({ type: 'cancelWarning', id: w.id });
    s.advance(0.1);
    expect(people(s).every((p) => p.goal.type === 'seat')).toBe(true);
  });

  test('a stop goes first; they come back to the warning after', () => {
    const s = sim();
    people(s).splice(1); // one operator
    const w = warn(s, 'EM60');
    expect(until(s, () => people(s)[0].goal.type === 'hmi' && people(s)[0].path.length > 0, 60)).toBe(true);
    s.command({ type: 'fault', target: 'EM40' });
    s.advance(0.1);
    expect(people(s)[0].goal).toMatchObject({ type: 'call', id: 'EM40' });
    expect(w.state).toBe('raised');
    expect(until(s, () => w.state === 'closed', 700)).toBe(true);
  });

  test('a stop behind the same door is repaired before they go on looking', () => {
    const s = sim();
    const w = sendTo(s, 'EM40');
    expect(until(s, () => s.state.plant.attended.includes(checkCall(w)), 60)).toBe(true);
    s.advance(3);
    s.command({ type: 'fault', target: 'EM40' });
    const { inspect } = w;
    expect(until(s, () => s.state.plant.attended.includes('EM40'), 5)).toBe(true);
    expect(w.inspect).toBeGreaterThan(inspect! - 0.1);
    expect(until(s, () => w.state === 'closed', 500)).toBe(true);
    expect(w.result).toBe('nothingFound');
  });

  test('the answer is about the first cleaning, also if there is another before it is given', () => {
    const s = sim('evening');
    const w = warn(s, 'EM40', 'clean');
    machine(s, w.door).dirt = 0.8;
    expect(until(s, () => w.state === 'done', 500)).toBe(true);
    cleaned(s.state.plant, w.door, 0.01);
    expect(until(s, () => w.state === 'closed', 300)).toBe(true);
    expect(w.result).toBe('fixed');
  });

  test('a mover freed during an E-stop was never a stop', () => {
    const s = sim();
    s.command({ type: 'abort' });
    s.command({ type: 'incident', kind: 'jam', station: 'EM41' });
    const w = warn(s, 'EM41');
    expect(until(s, () => w.state === 'closed', 400)).toBe(true);
    expect(w.result).toBe('fixed');
  });

  test('nobody goes to a door right beside someone at the HMI, but for a stop', () => {
    const s = sim('evening');
    const w = warn(s, 'EM40');
    expect(until(s, () => people(s).some((p) => p.goal.type === 'hmi' && p.path.length === 0), 120)).toBe(true);
    const reader = people(s).find((p) => p.goal.type === 'hmi')!;
    reader.idle = -60;
    s.command({ type: 'maintain', door: 'DOOR5', job: 'clean' });
    const { stand } = HMIS[w.hmi];
    for (let t = 0; t < 60; t += 0.1) {
      s.advance(0.1);
      if (reader.goal.type === 'hmi') for (const p of people(s)) if (p !== reader) expect(Math.hypot(p.x - stand.x, p.y - stand.y)).toBeGreaterThan(0.6);
    }
    expect(until(s, () => machine(s, 4).job === null, 300)).toBe(true);
  });

  test('a lamp is seen from in front and from near, not from behind or with the back to it', () => {
    const h = HMIS[0];
    const at = (x: number, y: number, heading: number) => noticing({ x, y, heading }, 0);
    expect(at(h.x, h.y - 2, Math.PI / 2)).toBeLessThan(3);
    expect(at(h.x, h.y - 2, -Math.PI / 2)).toBe(Infinity);
    expect(at(h.x - 2, h.y, Math.PI / 2)).toBeGreaterThan(at(h.x, h.y - 2, Math.PI / 2));
    expect(at(h.x, h.y - 6, Math.PI / 2)).toBeGreaterThan(at(h.x, h.y - 2, Math.PI / 2));
    // With everyone at the computer nobody sees it, however long it blinks.
    const s = sim('day');
    for (const p of people(s)) p.computer = true;
    s.advance(5);
    const w = warn(s, 'EM40');
    s.advance(120);
    expect(w).toMatchObject({ state: 'raised', noticedBy: null });
    for (const p of people(s)) p.computer = false;
    expect(until(s, () => w.state === 'accepted', 90)).toBe(true);
  });
});
