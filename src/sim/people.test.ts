import { describe, expect, test } from 'vitest';
import { cells } from './cells';
import { LINE } from './config';
import { AIRLOCK, CHAIRS, DOOR, SIT } from './floor';
import { type PeopleState, calls, createPeople, crew, shiftAt, stepPeople } from './people';
import { createPlant } from './plant';
import { stepRepairs } from './repairs';
import { Simulation } from './simulation';
import { random } from './rng';
import { steadyConfig } from './testing';
import type { Shift } from './types';

const DT = LINE.plcScan;

/** People in a hall whose line stands still, so only the test raises calls. Their repairs are the plant's. */
function hall(shift: Shift = 'day', seed = 3) {
  const plant = createPlant(LINE, { seed: 1 });
  const s = createPeople(seed, shift);
  const seen: { closest: number; travelled: number } = { closest: Infinity, travelled: 0 };
  let current = shift;
  const rng = { seed: 1 };
  const run = (seconds: number, each?: (s: PeopleState) => void) => {
    for (let t = 0; t < seconds; t += DT) {
      const before = new Map(s.list.map((p) => [p.id, { ...p }]));
      const shut = s.door === 0;
      stepPeople(s, plant, LINE, current, DT);
      stepRepairs(plant, LINE, rng, DT);
      check(s, before, shut, seen);
      each?.(s);
    }
  };
  return { s, plant, run, seen, shift: (x: Shift) => (current = x) };
}

/** What must hold at every moment: nobody appears, vanishes, jumps or walks through things. */
function check(s: PeopleState, before: Map<number, PeopleState['list'][number]>, shut: boolean, seen: { closest: number }): void {
  const hidden = (p: { x: number; y: number }) => AIRLOCK.some((a) => Math.hypot(a.x - p.x, a.y - p.y) < 0.1);
  for (const p of s.list) {
    const b = before.get(p.id);
    if (!b) {
      if (!shut || !hidden(p)) throw new Error(`person ${p.id} appeared at ${p.x}, ${p.y}`);
      continue;
    }
    before.delete(p.id);
    const step = Math.hypot(p.x - b.x, p.y - b.y);
    if (step > 1.4 * DT) throw new Error(`person ${p.id} jumped ${step} m`);
    if (step > 0 && p.sit > 0) throw new Error(`person ${p.id} slid on the chair`);
    if (Math.abs(p.sit - b.sit) > DT) throw new Error(`person ${p.id} sat down at once`);
    for (const c of cells) if (Math.abs(p.x - c.x) < c.w / 2 + 0.2 && Math.abs(-p.y - c.z) < c.d / 2 + 0.2) throw new Error(`person ${p.id} in machine ${c.id}`);
    // Through the wall only by the door, and only when it is open.
    if (Math.abs(p.y - DOOR.wall) < 0.3 && (Math.abs(p.x - DOOR.x) > DOOR.width / 2 - 0.2 || s.door < 0.9)) throw new Error(`person ${p.id} in the wall`);
    for (const q of s.list) if (q.id > p.id) seen.closest = Math.min(seen.closest, Math.hypot(p.x - q.x, p.y - q.y));
  }
  for (const b of before.values()) if (s.door > 0 || !hidden(b)) throw new Error(`person ${b.id} vanished at ${b.x}, ${b.y}`);
}

const ids = (s: PeopleState) => s.list.map((p) => p.id).sort();

describe('shifts', () => {
  test('go by the local clock', () => {
    const at = (h: number) => shiftAt(Date.UTC(2026, 11, 2, h));
    expect([5, 6, 13, 14, 21, 22, 0].map((h) => at(h))).toEqual(['night', 'day', 'day', 'evening', 'evening', 'night', 'night']);
  });

  test('the next crew takes over and the old one goes home through the airlock', () => {
    const h = hall('day');
    h.run(5);
    for (const next of ['evening', 'night', 'day'] as const) {
      h.shift(next);
      let together = 0;
      h.run(120, (s) => (together = Math.max(together, s.list.length)));
      expect(ids(h.s)).toEqual(crew(next));
      expect(together).toBeGreaterThan(crew(next).length);
      expect(h.s.handover).toBeNull();
      expect(h.s.list.every((p) => p.duty === 'on')).toBe(true);
    }
    // The whole time, passing each other without walking through anyone.
    expect(h.seen.closest).toBeGreaterThan(0.4);
  });

  test('changing the shift back and forth never leaves anyone stuck or duplicated', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const h = hall('day', seed);
      const order: Shift[] = ['evening', 'day', 'night', 'evening', 'night', 'day', 'evening'];
      order.forEach((x, i) => {
        h.shift(x);
        h.run(3 + ((i * 11 + seed * 7) % 40), (s) => expect(new Set(s.list.map((p) => p.id)).size).toBe(s.list.length));
      });
      h.run(200);
      expect(ids(h.s)).toEqual(crew('evening'));
    }
  });
});

describe('operators', () => {
  test('sit on chairs when nothing is wrong, and go round the line now and then', () => {
    const h = hall('evening');
    let far = 0;
    let seated = 0;
    let n = 0;
    h.run(900, (s) => {
      far = Math.max(far, ...s.list.map((p) => p.x));
      for (const p of s.list) {
        n++;
        if (p.sit === 1) {
          seated++;
          expect(CHAIRS.some((c) => Math.hypot(c.x + SIT.back - p.x, c.y - p.y) < 0.01)).toBe(true);
        }
      }
    });
    expect(far).toBeGreaterThan(4);
    expect(seated / n).toBeGreaterThan(0.7);
    expect(seated / n).toBeLessThan(0.98);
  });

  test('walk to a station with a fault, stay until it is cleared, and go back to a chair', () => {
    const h = hall();
    h.run(2);
    h.s.nextRound = 1000;
    const i = LINE.stations.findIndex((d) => d.robots?.length);
    h.plant.stations[i].robots[0].fault = 60;
    h.run(25);
    expect(h.plant.stations[i].robots[0].fault).toBeLessThan(58);
    const at = calls(h.plant, LINE)[0];
    const there = h.s.list.filter((p) => p.working);
    expect(there).toHaveLength(1);
    expect(Math.hypot(there[0].x - at.x, there[0].y - at.y)).toBeLessThan(0.01);
    h.run(20);
    expect(there[0].working).toBe(true);
    h.plant.stations[i].robots[0].fault = 0;
    h.run(25);
    expect(h.s.list.every((p) => p.sit === 1)).toBe(true);
  });

  test('get to every place that can call in time', () => {
    const h = hall('night');
    const raise: (() => (v: number) => void)[] = [
      ...h.plant.stations.filter((st) => st.robots.length).map((st) => () => (v: number) => void (st.robots[0].fault = v)),
      ...h.plant.feeders.map((f) => () => (v: number) => void (f.jam = v)),
      ...(['dialJam', 'labelRoll', 'orienter', 'destacker'] as const).map((a) => () => (v: number) => void (h.plant.alarms[a] = v)),
    ];
    for (const r of raise) {
      r()(60);
      h.run(22);
      expect(h.s.list.filter((p) => p.working)).toHaveLength(1);
      r()(0);
      h.run(12);
    }
  });

  test('keep their distance through a busy shift', () => {
    // Far more calls than in a real shift, so people cross each other's way all the time.
    let near = 0;
    let moments = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const h = hall('day', seed);
      const st = h.plant.stations.filter((x) => x.robots.length);
      const count = (s: PeopleState) => {
        moments++;
        if (s.list.some((p) => s.list.some((q) => q.id > p.id && Math.hypot(p.x - q.x, p.y - q.y) < 0.35))) near++;
      };
      for (let k = 0; k < 40; k++) {
        const a = st[(k * 5 + seed) % st.length].robots[0];
        const b = h.plant.feeders[k % h.plant.feeders.length];
        a.fault = 30;
        b.jam = k % 3 ? 20 : 0;
        h.run(26, count);
        a.fault = b.jam = 0;
        h.run((k * 7 + seed) % 23, count);
      }
    }
    expect(near / moments).toBeLessThan(0.0005);
  });

  /** Runs the hall until a stop is cleared. Returns how long it took. */
  const clear = (h: ReturnType<typeof hall>, left: () => number): number => {
    let t = 0;
    for (; left() > 0; t += DT) {
      if (t > 300) throw new Error('never cleared');
      h.run(DT);
    }
    return t;
  };

  test('a stop lasts longer the further away they are', () => {
    const time = (feeder: string) => {
      const h = hall('day', 4);
      h.s.nextRound = 1000;
      h.run(1);
      const f = h.plant.feeders.find((x) => x.id === feeder)!;
      f.jam = 20;
      return clear(h, () => f.jam);
    };
    // The infeed is by the chairs; the housings are at the far end on the other side of the line.
    expect(time('bodies')).toBeGreaterThan(20 + 3);
    expect(time('housings')).toBeGreaterThan(time('bodies') + 6);
    expect(time('housings')).toBeLessThan(20 + 25);
  });

  test('a stop nobody is at is not worked off; with everyone busy it waits its turn', () => {
    const h = hall('night');
    h.s.nextRound = 1000;
    const p = h.plant;
    const [a, b, c] = ['bodies', 'housings'].map((id) => p.feeders.find((f) => f.id === id)!).concat(p.feeders.find((f) => f.id === 'bases')!);
    a.jam = b.jam = 40;
    h.run(1);
    c.jam = 5;
    h.run(30);
    expect([...p.attended].sort()).toEqual(['bodies', 'housings']);
    expect(c.jam).toBe(5);
    expect(a.jam).toBeLessThan(20);
    b.jam = 0;
    a.jam = 40;
    clear(h, () => c.jam);
    expect(p.attended).toContain('bodies');
  });

  test('one operator clears two robots of a station one after the other', () => {
    const h = hall();
    const i = LINE.stations.findIndex((d) => (d.robots?.length ?? 0) > 1);
    const rs = h.plant.stations[i].robots;
    rs[0].fault = rs[1].fault = 10;
    let both = 0;
    for (let t = 0; t < 60; t += DT) {
      h.run(DT);
      if (h.plant.attended.length > 1) both++;
    }
    expect(both).toBe(0);
    expect(rs.map((r) => r.fault).slice(0, 2)).toEqual([0, 0]);
  });

  test('every stop is cleared in the end, also while the shifts keep changing', () => {
    const h = hall('day', 2);
    const { feeders, stations } = h.plant;
    const st = stations.flatMap((x, i) => x.robots.map((r, k) => ({ r, id: LINE.stations[i].robots![k].id })));
    const since = new Map<string, number>();
    let longest = 0;
    let t = 0;
    const order: Shift[] = ['day', 'evening', 'night'];
    h.run(3600, () => {
      t += DT;
      const n = Math.round(t / DT);
      if (n % 2500 === 0) st[(n / 2500) % st.length].r.fault ||= 35;
      if (n % 6100 === 0) feeders[(n / 6100) % feeders.length].jam ||= 25;
      if (n % 4700 === 0) h.shift(order[(n / 4700) % 3]);
      const watch = (id: string, left: number) => {
        if (left > 0) since.set(id, since.get(id) ?? t);
        else if (since.has(id)) {
          longest = Math.max(longest, t - since.get(id)!);
          since.delete(id);
        }
      };
      for (const { r, id } of st) watch(id, r.fault);
      for (const f of feeders) watch(f.id, f.jam);
    });
    expect(longest).toBeGreaterThan(40);
    expect(longest).toBeLessThan(200);
    for (const from of since.values()) expect(t - from).toBeLessThan(200);
  });

  test("a call isn't left waiting for ever by new ones where the operators already are", () => {
    const h = hall('night', 5);
    h.s.nextRound = 1e9;
    const p = h.plant;
    const em11 = p.stations[LINE.stations.findIndex((d) => d.id === 'EM11')].robots;
    em11[0].fault = 20;
    p.alarms.dialJam = 20;
    h.run(20);
    p.alarms.destacker = 20;
    // Both places always have something new.
    const left = () => p.alarms.destacker;
    let t = 0;
    for (; left() > 0 && t < 300; t += DT) {
      em11.forEach((r, k) => r.fault === 0 && !p.attended.includes(['EM11-BODY', 'EM11-SPRING'][k]) && (r.fault = 20));
      for (const id of ['dialJam', 'labelRoll'] as const) if (p.alarms[id] === 0 && !p.attended.includes(id)) p.alarms[id] = 20;
      h.run(DT);
    }
    expect(t).toBeLessThan(45 + 20 + 20 + 20);
  });

  test('nobody walks through anyone in the airlock, however the shifts change', () => {
    let close = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const h = hall('day', seed);
      const rng = { seed };
      for (let k = 0; k < 12; k++) {
        if (random(rng) < 0.6) h.plant.feeders[Math.floor(random(rng) * 4)].jam = 5 + 50 * random(rng);
        h.shift((['day', 'evening', 'night'] as const)[Math.floor(random(rng) * 3)]);
        h.run(5 + 50 * random(rng), (s) => {
          const inside = s.list.filter((p) => p.y > DOOR.wall);
          for (const p of inside) for (const q of inside) if (q.id > p.id && Math.hypot(p.x - q.x, p.y - q.y) < 0.3) close++;
        });
      }
    }
    expect(close).toBe(0);
  });

  test('repairs go on during an E-stop and are reported; the robot stays still until Start', () => {
    const s = new Simulation({ seed: 5, shift: 'day', cfg: steadyConfig() });
    s.command({ type: 'start' });
    s.advance(30);
    s.command({ type: 'fault', target: 'EM60-DESTACKER' });
    s.command({ type: 'abort' });
    s.drainEvents();
    s.advance(100);
    expect(s.state.plc.machine).toBe('Aborted');
    expect(s.state.plant.alarms.destacker).toBe(0);
    expect(s.drainEvents().some((e) => e.kind === 'station' && e.code === 'destackerRefilled')).toBe(true);
  });

  test("a station shows the work left on the robot being repaired, not another one's", () => {
    const s = new Simulation({ seed: 5, shift: 'day', cfg: steadyConfig() });
    const i = LINE.stations.findIndex((d) => d.id === 'EM11');
    const [body, spring] = s.state.plant.stations[i].robots;
    body.fault = 15;
    s.advance(0.1);
    spring.fault = 80;
    s.advance(15);
    expect(s.state.plant.attended).toEqual(['EM11-BODY']);
    expect(s.frame().stations[i].fault).toBe(body.fault);
  });

  test('the same seed on the same shift gives the same line, whatever the scene seed', () => {
    const run = (sceneSeed: number) => {
      const s = new Simulation({ seed: 5, shift: 'day', sceneSeed });
      s.command({ type: 'start' });
      s.advance(40);
      s.command({ type: 'fault', target: 'EM11-BODY' });
      s.advance(80);
      return { good: s.state.mes.good, movers: s.state.plant.movers.map((m) => m.s), rng: s.state.rng.seed };
    };
    expect(run(1)).toEqual(run(2));
  });

  test('the lighting follows the shift unless it is fixed', () => {
    const s = new Simulation({ seed: 5, shift: 'day', lighting: 'shift' });
    s.command({ type: 'scene', shift: 'night' });
    s.advance(0.1);
    expect(s.frame().scene).toMatchObject({ shift: 'night', lighting: 'night' });
    s.command({ type: 'scene', lighting: 'dim' });
    s.command({ type: 'scene', shift: 'evening' });
    s.advance(0.1);
    expect(s.frame().scene).toMatchObject({ shift: 'evening', lighting: 'dim' });
  });
});
