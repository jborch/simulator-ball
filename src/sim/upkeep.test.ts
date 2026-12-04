import { describe, expect, test } from 'vitest';
import { parseToHost } from '../server/validate';
import { LINE } from './config';
import { KITS } from './floor';
import { GUARD_DOORS } from './guards';
import { calls } from './people';
import { Simulation } from './simulation';
import { sendTo, steadyConfig } from './testing';
import type { Shift, SimEvent } from './types';
import { type Job, risk } from './upkeep';
import { checkCall } from './warnings';

/** A line without random faults, its machines clean and serviced unless the test makes them otherwise. */
function sim(shift: Shift = 'evening', seed = 8): Simulation {
  const s = new Simulation({ seed, cfg: steadyConfig(), epochMs: Date.UTC(2026, 10, 20, 8), shift });
  for (const m of s.state.plant.upkeep.machines) m.dirt = m.wear = 0;
  s.state.people.list.forEach((p) => (p.until = 1e9));
  s.command({ type: 'start' });
  s.advance(60);
  s.drainEvents();
  return s;
}

const codes = (events: SimEvent[]) => events.flatMap((e) => (e.kind === 'station' ? [e.code] : []));
function until(s: Simulation, done: () => boolean, limit: number, step = 0.1): boolean {
  for (let t = 0; t < limit; t += step) {
    if (done()) return true;
    s.advance(step);
  }
  return done();
}
const machine = (s: Simulation, door: number) => s.state.plant.upkeep.machines[door];
const holder = (s: Simulation) => s.state.people.list.find((p) => p.kit);

describe('cleaning and maintenance', { timeout: 60_000 }, () => {
  test('machines get dirty and worn while the line runs, not while it stands', () => {
    const s = sim();
    const before = structuredClone(s.state.plant.upkeep.machines);
    s.advance(120);
    s.state.plant.upkeep.machines.forEach((m, i) => {
      expect(m.dirt).toBeCloseTo(before[i].dirt + (m.soiling * 120) / (3600 * LINE.upkeep.dirtyAfter), 6);
      expect(m.wear).toBeCloseTo(before[i].wear + 120 / (3600 * LINE.upkeep.wornAfter), 6);
    });
    s.command({ type: 'stop' });
    s.advance(30);
    const still = structuredClone(s.state.plant.upkeep.machines);
    s.advance(30);
    expect(s.state.plant.upkeep.machines).toEqual(still);
  });

  test('dirt and wear raise the risk from below the usual to well above it', () => {
    expect(risk(LINE, 0)).toBeLessThan(0.6);
    expect(risk(LINE, 0.35)).toBeCloseTo(1, 1);
    expect(risk(LINE, 1)).toBeGreaterThan(2.5);
  });

  test.each([['clean', 3, ['cleaningStarted', 'cleaningDone']], ['service', 4, ['serviceStarted', 'serviceDone']]] as const)(
    'an operator who is to %s a machine fetches the kit, does it behind the open door and puts the kit back',
    (job, door, events) => {
      const s = sim();
      const m = machine(s, door);
      m.dirt = m.wear = 0.9;
      expect(s.command({ type: 'maintain', door: GUARD_DOORS[door].id, job })).toBe(true);
      // Nothing happens to the machine before someone has been to the rack.
      expect(until(s, () => !!holder(s), 60)).toBe(true);
      const p = holder(s)!;
      expect(Math.hypot(p.x - KITS[job].x, p.y - KITS[job].y)).toBeLessThan(0.1);
      expect(p.kit).toBe(job);
      expect(m.left).toBe(m.total);
      expect(until(s, () => s.state.plant.attended.includes(`${job}-${door}`), 60)).toBe(true);
      expect(s.state.plant.guards[door].k).toBe(1);
      // The robots behind the door stand still; dirt goes as they wipe, wear when they are done.
      s.advance(m.left / 2);
      if (job === 'clean') {
        expect(m.dirt).toBeGreaterThan(0.3);
        expect(m.dirt).toBeLessThan(0.6);
      } else expect(m.wear).toBeGreaterThan(0.8);
      expect(until(s, () => m.job === null, 120)).toBe(true);
      expect(job === 'clean' ? m.dirt : m.wear).toBeLessThan(0.001);
      expect(job === 'clean' ? m.wear : m.dirt).toBeGreaterThan(0.8);
      expect(until(s, () => !holder(s), 60)).toBe(true);
      expect(Math.hypot(p.x - KITS[job].x, p.y - KITS[job].y)).toBeLessThan(0.1);
      expect(until(s, () => p.sit === 1, 60)).toBe(true);
      expect(s.state.plant.guards[door].k).toBe(0);
      const es = s.drainEvents();
      expect(codes(es)).toEqual(events);
      expect(es.find((e) => e.kind === 'station')).toMatchObject({ process: `L07-${GUARD_DOORS[door].unit}-${GUARD_DOORS[door].id}` });
    },
  );

  test('a service puts right the early signs at that machine, a cleaning only sweeps up the shavings', () => {
    const s = sim();
    for (const kind of ['oilLeak', 'debris'] as const) expect(s.command({ type: 'incident', kind, station: 'EM14B', seconds: 3000 })).toBe(true);
    s.command({ type: 'incident', kind: 'looseHose', station: 'EM40', seconds: 3000 });
    s.drainIncidents();
    const left = () => s.state.plant.incidents.list.map((x) => x.kind);
    s.command({ type: 'maintain', door: 'DOOR3', job: 'clean' });
    expect(until(s, () => machine(s, 2).job === null, 200)).toBe(true);
    expect(left()).toEqual(['oilLeak', 'looseHose']);
    s.command({ type: 'maintain', door: 'DOOR3', job: 'service' });
    expect(until(s, () => machine(s, 2).job === null, 300)).toBe(true);
    expect(left()).toEqual(['looseHose']);
    expect(s.drainIncidents().filter((c) => c.event === 'end').map((c) => c.how)).toEqual(['fixed', 'fixed']);
    expect(s.state.plant.incidents).toMatchObject({ stops: 0, averted: 2 });
  });

  test('a stop behind the same door is repaired before they go on cleaning', () => {
    const s = sim();
    const m = machine(s, 2);
    s.command({ type: 'maintain', door: 'DOOR3', job: 'clean' });
    expect(until(s, () => s.state.plant.attended.includes('clean-2'), 90)).toBe(true);
    const p = holder(s)!;
    for (const target of ['EM14A', 'EM14D']) {
      s.advance(3);
      expect(m.job).toBe('clean');
      expect(s.command({ type: 'fault', target })).toBe(true);
      const { left } = m;
      expect(until(s, () => s.state.plant.attended.includes(target), 30)).toBe(true);
      expect(m.left).toBeGreaterThan(left - 0.2);
      expect(p.goal).toMatchObject({ type: 'call', id: target });
      expect(until(s, () => s.state.plant.attended.includes('clean-2'), 300)).toBe(true);
      expect(p.goal).toMatchObject({ type: 'call', id: 'clean-2' });
    }
    expect(until(s, () => m.job === null, 120)).toBe(true);
    expect(codes(s.drainEvents()).filter((c) => c.startsWith('cleaning'))).toEqual(['cleaningStarted', 'cleaningDone']);
  });

  test('a stop goes before an older look at something else behind the same door', () => {
    const s = sim('day');
    s.command({ type: 'maintain', door: 'DOOR3', job: 'service' });
    expect(until(s, () => s.state.plant.attended.includes('service-2'), 120)).toBe(true);
    machine(s, 2).left = machine(s, 2).total = 140;
    const check = checkCall(sendTo(s, 'EM14B'));
    s.advance(50);
    s.command({ type: 'fault', target: 'EM14A' });
    const order: string[] = [];
    expect(
      until(
        s,
        () => {
          for (const id of s.state.plant.attended) if (order.at(-1) !== id) order.push(id);
          return order.includes(check);
        },
        400,
      ),
    ).toBe(true);
    expect(order.filter((id) => id !== 'service-2')).toEqual(['EM14A', check]);
  });

  test('the same job ordered again at once is a job of its own', () => {
    const s = sim();
    s.command({ type: 'maintain', door: 'DOOR5', job: 'clean' });
    const m = machine(s, 4);
    expect(until(s, () => m.left < 0.05 && m.left > 0, 200, 0.001)).toBe(true);
    expect(until(s, () => m.job === null, 1, 0.001)).toBe(true);
    s.command({ type: 'maintain', door: 'DOOR5', job: 'clean' });
    expect(until(s, () => m.job === null, 200)).toBe(true);
    s.advance(0.1);
    expect(codes(s.drainEvents())).toEqual(['cleaningStarted', 'cleaningDone', 'cleaningStarted', 'cleaningDone']);
  });

  test('when nobody else can go to a stop, whoever is cleaning breaks off, and comes back after', () => {
    const s = sim('night');
    s.command({ type: 'maintain', door: 'DOOR2', job: 'clean' });
    expect(until(s, () => s.state.plant.attended.includes('clean-1'), 90)).toBe(true);
    const p = holder(s)!;
    const m = machine(s, 1);
    m.left = m.total = 60;
    s.command({ type: 'fault', target: 'EM40' });
    s.command({ type: 'fault', target: 'EM60' });
    const robot = (id: string) => s.state.plant.stations.find((x) => x.id === id)!.robots[0];
    robot('EM40').fault = robot('EM60').fault = 80;
    expect(until(s, () => p.goal.type === 'call' && (p.goal.id === 'EM40' || p.goal.id === 'EM60'), 30)).toBe(true);
    expect(m.left).toBeGreaterThan(30);
    // The kit goes with them.
    expect(p.kit).toBe('clean');
    expect(until(s, () => s.state.plant.attended.includes('clean-1'), 250)).toBe(true);
    expect(until(s, () => m.job === null && !holder(s), 150)).toBe(true);
  });

  test('both kits can be out at once, and one person does the machines that need the same one', () => {
    const s = sim('day');
    const jobs: [string, Job][] = [['DOOR1', 'clean'], ['DOOR4', 'clean'], ['DOOR7', 'service']];
    for (const [door, job] of jobs) s.command({ type: 'maintain', door, job });
    const cleaners = new Set<number>();
    let both = false;
    expect(
      until(
        s,
        () => {
          const kits = s.state.people.list.filter((p) => p.kit);
          expect(new Set(kits.map((p) => p.kit)).size).toBe(kits.length);
          for (const p of kits) if (p.kit === 'clean') cleaners.add(p.id);
          both ||= kits.length === 2;
          return s.state.plant.upkeep.machines.every((m) => !m.job) && !kits.length;
        },
        600,
      ),
    ).toBe(true);
    expect(both).toBe(true);
    expect(cleaners.size).toBe(1);
  });

  test('a machine someone is at already keeps its job; otherwise the last order counts', () => {
    const s = sim();
    expect(s.command({ type: 'maintain', door: 'DOOR6', job: 'clean' })).toBe(true);
    expect(s.command({ type: 'maintain', door: 'DOOR6', job: 'service' })).toBe(true);
    expect(machine(s, 5).job).toBe('service');
    expect(until(s, () => machine(s, 5).left < machine(s, 5).total, 120)).toBe(true);
    expect(s.command({ type: 'maintain', door: 'DOOR6', job: 'clean' })).toBe(false);
    expect(s.command({ type: 'maintain', door: 'DOOR9', job: 'clean' })).toBe(false);
    expect(machine(s, 5).job).toBe('service');
  });

  test('a change of shift in the middle of it: they finish, put the kit back and go home', () => {
    const s = sim('evening');
    s.command({ type: 'maintain', door: 'DOOR5', job: 'service' });
    expect(until(s, () => s.state.plant.attended.includes('service-4'), 120)).toBe(true);
    const { id } = holder(s)!;
    s.command({ type: 'scene', shift: 'night' });
    expect(until(s, () => machine(s, 4).job === null, 200)).toBe(true);
    expect(holder(s)!.id).toBe(id);
    expect(until(s, () => !s.state.people.list.some((p) => p.shift === 'evening'), 120)).toBe(true);
    expect(s.state.people.list.every((p) => !p.kit)).toBe(true);
  });
});

describe('planned maintenance', { timeout: 60_000 }, () => {
  /** With faults on (or nothing is planned) but none of them happening by themselves. */
  function planned(shift: Shift) {
    const cfg = steadyConfig((c) => {
      c.faults.enabled = true;
      Object.assign(c.faults, { feederJamPerPart: 0, robotMtbf: 1e9, dialJamPerIndex: 0, orienterMtbf: 1e9, pressOverload: 0, labelRoll: 1e6, trayStack: 1e6 });
      c.incidents.perHour = { gradual: 1e-9, sudden: 1e-9 };
    });
    const s = new Simulation({ seed: 5, cfg, shift, oddities: false });
    for (const m of s.state.plant.upkeep.machines) m.dirt = m.wear = 0;
    s.command({ type: 'start' });
    s.advance(30);
    return s;
  }
  const job = (s: Simulation) => s.state.plant.upkeep.machines.map((m) => m.job);

  test('each shift cleans and services at its own point, the most overdue first and one at a time', () => {
    for (const [shift, dirt, expected] of [['day', 0.7, null], ['night', 0.7, 'clean']] as const) {
      const s = planned(shift);
      machine(s, 3).dirt = dirt;
      s.advance(1);
      expect(job(s)[3]).toBe(expected);
    }
    const s = planned('day');
    machine(s, 1).dirt = 0.9;
    machine(s, 6).wear = 0.9;
    s.advance(1);
    expect(job(s).filter(Boolean)).toEqual(['service']);
    expect(until(s, () => !job(s)[6], 300)).toBe(true);
    expect(until(s, () => job(s)[1] === 'clean', 120)).toBe(true);
  });

  test('it waits until someone stays free for the next stop, and can be turned off', () => {
    const s = planned('night');
    machine(s, 3).dirt = 1;
    s.command({ type: 'fault', target: 'EM11-BODY' });
    s.advance(0.5);
    expect(job(s)[3]).toBe(null);
    expect(until(s, () => job(s)[3] === 'clean', 300)).toBe(true);
    const off = planned('night');
    off.command({ type: 'maintenance', planned: false });
    machine(off, 3).dirt = 1;
    off.advance(60);
    expect(job(off)[3]).toBe(null);
  });

  test('a full cart waits while one of two is cleaning, and the other way round', () => {
    const s = planned('night');
    s.state.people.cart.trays = 18;
    machine(s, 3).dirt = 1;
    s.state.people.list.forEach((p) => (p.until = 0));
    let cleaned = false;
    let out = false;
    expect(
      until(
        s,
        () => {
          const people = s.state.people;
          const cleaning = people.list.some((p) => p.kit);
          const away = people.out.length > 0 || people.list.some((p) => p.push || (p.goal.type === 'cart' && p.goal.job === 'fetch'));
          expect(cleaning && away).toBe(false);
          cleaned ||= cleaning;
          out ||= away;
          return cleaned && out && !cleaning && !away;
        },
        1800,
      ),
    ).toBe(true);
  });

  test('while the line stands still they do what is due soon', () => {
    const s = planned('evening');
    machine(s, 3).dirt = 0.5;
    s.advance(30);
    expect(job(s)[3]).toBe(null);
    s.command({ type: 'stop' });
    expect(until(s, () => job(s)[3] === 'clean', 60)).toBe(true);
  });

  test('nothing is due in a line without faults', () => {
    const s = sim();
    machine(s, 3).dirt = 1;
    s.advance(60);
    expect(calls(s.state.plant, s.cfg)).toEqual([]);
  });
});

test('a worn machine brings on its own early signs, not those of one that has just been serviced', () => {
  const started = (worn: number) => {
    const cfg = steadyConfig((c) => {
      c.faults.enabled = true;
      Object.assign(c.faults, { feederJamPerPart: 0, robotMtbf: 1e9, dialJamPerIndex: 0, orienterMtbf: 1e9, pressOverload: 0 });
      // Only EM31's label web, behind DOOR5.
      for (const k of Object.keys(c.incidents.gradual) as (keyof typeof c.incidents.gradual)[]) c.incidents.gradual[k] = k === 'labelWeb' ? 1 : 0;
      c.incidents.perHour = { gradual: 30, sudden: 1e-9 };
    });
    const s = new Simulation({ seed: 5, cfg, shift: 'evening', oddities: false, maintenance: false });
    s.state.plant.upkeep.machines.forEach((m, i) => (m.dirt = m.wear = i === 4 ? (worn === 4 ? 1 : 0) : worn === 4 ? 0 : worn));
    s.command({ type: 'start' });
    until(s, () => s.state.plant.incidents.list.length > 0, 1200);
    return s.state.plant.incidents.list[0].t;
  };
  expect(started(1)).toBeCloseTo(started(0), 1);
  expect(started(4)).toBeLessThan(started(0) / 3);
});

test('viewer commands for maintenance are checked', () => {
  const parse = (command: unknown) => parseToHost(JSON.stringify({ type: 'command', command, origin: 't' }));
  expect(parse({ type: 'maintain', door: 'DOOR3', job: 'clean', x: 1 })).toEqual({ type: 'command', origin: 't', command: { type: 'maintain', door: 'DOOR3', job: 'clean' } });
  for (const bad of [{ type: 'maintain', door: 'DOOR9', job: 'clean' }, { type: 'maintain', door: 'DOOR3', job: 'burn' }, { type: 'maintain', job: 'clean' }, { type: 'maintenance' }, { type: 'maintenance', planned: 1 }]) expect(parse(bad)).toBeNull();
  expect(parse({ type: 'maintenance', planned: false })).not.toBeNull();
});
