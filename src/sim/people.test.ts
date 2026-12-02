import { describe, expect, test } from 'vitest';
import { cells } from './cells';
import { LINE } from './config';
import { AIRLOCK, CHAIRS, DOOR, SIT } from './floor';
import { type PeopleState, calls, createPeople, crew, shiftAt, stepPeople } from './people';
import { createPlant } from './plant';
import { Simulation } from './simulation';
import type { Shift } from './types';

const DT = LINE.plcScan;

/** People in a hall whose line stands still, so only the test raises calls. */
function hall(shift: Shift = 'day', seed = 3) {
  const plant = createPlant(LINE, { seed: 1 });
  const s = createPeople(seed, shift);
  const seen: { closest: number; travelled: number } = { closest: Infinity, travelled: 0 };
  let current = shift;
  const run = (seconds: number, each?: (s: PeopleState) => void) => {
    for (let t = 0; t < seconds; t += DT) {
      const before = new Map(s.list.map((p) => [p.id, { ...p }]));
      const shut = s.door === 0;
      stepPeople(s, plant, LINE, current, DT);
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
    const at = (h: number, offset = 0) => shiftAt(Date.UTC(2026, 11, 2, h), offset);
    expect([5, 6, 13, 14, 21, 22, 0].map((h) => at(h))).toEqual(['night', 'day', 'day', 'evening', 'evening', 'night', 'night']);
    expect(at(5, 60)).toBe('day');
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

  test("don't change how the line runs", () => {
    const run = (shift: Shift) => {
      const s = new Simulation({ seed: 5, shift });
      s.command({ type: 'start' });
      s.advance(60);
      s.command({ type: 'scene', shift: 'night' });
      s.advance(60);
      return { good: s.state.mes.good, movers: s.state.plant.movers.map((m) => m.s), rng: s.state.rng.seed };
    };
    expect(run('day')).toEqual(run('evening'));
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
