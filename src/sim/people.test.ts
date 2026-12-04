import { describe, expect, test } from 'vitest';
import { cells } from './cells';
import { LINE } from './config';
import { AIRLOCK, BENCH, CART, CHAIRS, DESK, DOOR } from './floor';
import { END_BAY, GUARD_DOORS, zones } from './guards';
import { type PeopleState, calls, createPeople, crew, shiftAt, stepPeople } from './people';
import { createPlant } from './plant';
import { stepRepairs } from './repairs';
import { Simulation } from './simulation';
import { random } from './rng';
import { steadyConfig } from './testing';
import type { Shift } from './types';

const DT = LINE.plcScan;

/** Desk, test bench and the ends of the enclosure, with room for a body round them. */
const SOLID = [
  { x0: DESK.back, x1: DESK.front + 0.15, y0: DESK.from - 0.15, y1: DESK.to + 0.15 },
  { x0: BENCH.back, x1: BENCH.front + 0.15, y0: BENCH.from, y1: BENCH.to },
  { x0: -END_BAY.x - 0.2, x1: END_BAY.x + 0.2, y0: -END_BAY.y - 0.2, y1: END_BAY.y + 0.2 },
];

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

/** Nobody gets up of their own accord, or sits at the computer. */
function calm(s: PeopleState): void {
  for (const p of s.list) {
    p.until = 1e9;
    p.computer = false;
  }
}

/** What must hold at every moment: nobody appears, vanishes, jumps or walks through things. */
function check(s: PeopleState, before: Map<number, PeopleState['list'][number]>, shut: boolean, seen: { closest: number }): void {
  const hidden = (p: { x: number; y: number }) => [...AIRLOCK, CART.inAirlock, CART.from].some((a) => Math.hypot(a.x - p.x, a.y - p.y) < 0.1);
  for (const p of s.list) {
    const b = before.get(p.id);
    if (!b) {
      if (!shut || !hidden(p)) throw new Error(`person ${p.id} appeared at ${p.x}, ${p.y}`);
      continue;
    }
    before.delete(p.id);
    const step = Math.hypot(p.x - b.x, p.y - b.y);
    if (step > 1.4 * DT) throw new Error(`person ${p.id} jumped ${step} m`);
    if (step > 0 && p.sit > 0 && p.sit < 1) throw new Error(`person ${p.id} slid on the chair`);
    for (const r of SOLID) if (p.x > r.x0 && p.x < r.x1 && p.y > r.y0 && p.y < r.y1 && p.sit === 0) throw new Error(`person ${p.id} in the furniture or the enclosure`);
    if (Math.abs(p.sit - b.sit) > DT) throw new Error(`person ${p.id} sat down at once`);
    for (const c of cells) if (Math.abs(p.x - c.x) < c.w / 2 + 0.2 && Math.abs(-p.y - c.z) < c.d / 2 + 0.2) throw new Error(`person ${p.id} in machine ${c.id}`);
    // Through the wall only by the door, and only when it is open.
    if (Math.abs(p.y - DOOR.wall) < 0.3 && (Math.abs(p.x - DOOR.x) > DOOR.width / 2 - 0.2 || s.door < 0.9)) throw new Error(`person ${p.id} in the wall`);
    for (const q of s.list) if (q.id > p.id) seen.closest = Math.min(seen.closest, Math.hypot(p.x - q.x, p.y - q.y));
  }
  for (const b of before.values()) if (s.door > 0 || !hidden(b)) throw new Error(`person ${b.id} vanished at ${b.x}, ${b.y}`);
}

/** Runs the hall until a stop is cleared. Returns how long it took. */
function clear(h: ReturnType<typeof hall>, left: () => number): number {
  let t = 0;
  for (; left() > 0; t += DT) {
    if (t > 300) throw new Error('never cleared');
    h.run(DT);
  }
  return t;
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

  test('during overlapping handovers nobody walks through someone standing there', () => {
    let close = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const h = hall('day', seed);
      h.run(1);
      const watch = (s: PeopleState) => {
        for (const p of s.list)
          for (const q of s.list)
            if (p !== q && p.goal.type === 'handover' && p.path.length === 0 && q.goal.type === 'handover' && q.path.length > 0 && Math.hypot(p.x - q.x, p.y - q.y) < 0.35) close++;
      };
      h.shift('evening');
      h.run(10 + seed, watch);
      h.shift('night');
      h.run(60, watch);
    }
    expect(close).toBe(0);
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
  /** How each shift spends a quiet hour, as a share of its time. */
  const hour = (shift: Shift) => {
    const h = hall(shift, 6);
    const share = { computer: 0, seated: 0, walking: 0, machines: 0, bench: 0, out: 0 };
    let n = 0;
    h.run(3600, (s) => {
      n += crew(shift).length;
      share.out += s.out.length;
      for (const p of s.list) {
        if (p.act === 'type') share.computer++;
        if (p.sit > 0) share.seated++;
        else if (p.v > 0) share.walking++;
        else if (p.goal.type === 'look') share.machines++;
        else if (p.goal.type === 'bench') share.bench++;
        if (p.sit === 1) expect(CHAIRS.some((c) => Math.abs(Math.hypot(c.x - p.x, c.y - p.y) - 0.42) < 0.01)).toBe(true);
      }
    });
    for (const k of Object.keys(share) as (keyof typeof share)[]) share[k] /= n;
    return share;
  };

  test('the day shift works at the computer, the bench and elsewhere; the night shift walks the line', () => {
    const [day, evening, night] = [hour('day'), hour('evening'), hour('night')];
    expect(day.computer).toBeGreaterThan(0.4);
    expect(day.out).toBeGreaterThan(0.05);
    expect(day.bench).toBeGreaterThan(0.05);
    expect(night.out).toBe(0);
    expect(night.walking + night.machines).toBeGreaterThan(0.5);
    expect(night.walking).toBeGreaterThan(3 * day.walking);
    expect(evening.walking).toBeGreaterThan(day.walking);
    expect(evening.walking).toBeLessThan(night.walking);
    expect(night.computer).toBeLessThan(evening.computer);
    expect(evening.computer).toBeLessThan(day.computer);
  }, 30_000);

  test('it takes someone at the computer longer to get to a fault than someone facing the line', () => {
    const time = (computer: boolean) => {
      const h = hall('day', 4);
      calm(h.s);
      for (const p of h.s.list) p.computer = computer;
      h.run(3);
      h.plant.feeders[0].jam = 10;
      return clear(h, () => h.plant.feeders[0].jam);
    };
    expect(time(true)).toBeGreaterThan(time(false) + 4);
  });

  test('walk to a station with a fault, stay until it is cleared, and go back to a chair', () => {
    const h = hall();
    h.run(2);
    calm(h.s);
    const i = LINE.stations.findIndex((d) => d.robots?.length);
    h.plant.stations[i].robots[0].fault = 60;
    h.run(25);
    expect(h.plant.stations[i].robots[0].fault).toBeLessThan(58);
    const at = calls(h.plant, LINE)[0];
    const there = h.s.list.filter((p) => p.act === 'work');
    expect(there).toHaveLength(1);
    expect(Math.hypot(there[0].x - at.x, there[0].y - at.y)).toBeLessThan(0.01);
    h.run(20);
    expect(there[0].act).toBe('work');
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
      expect(h.s.list.filter((p) => p.act === 'work')).toHaveLength(1);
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

  test('a stop lasts longer the further away they are', () => {
    const time = (feeder: string) => {
      const h = hall('day', 4);
      calm(h.s);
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
    calm(h.s);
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
    calm(h.s);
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

describe('guard doors', () => {
  test('are opened to fix something and shut again after it, and only by whoever stands there', () => {
    const h = hall('evening', 8);
    const z = zones(LINE);
    const opened: number[] = [];
    const was = h.plant.guards.map(() => false);
    const watch = (s: PeopleState) =>
      h.plant.guards.forEach((g, i) => {
        if (g.k > 0 && !was[i]) opened.push(i);
        was[i] = g.k > 0;
        const at = s.list.filter((p) => p.goal.type === 'call' && p.goal.door === i && p.path.length === 0);
        if (g.k > 0) expect(at).toHaveLength(1);
        if (g.k > 0) expect(Math.abs(at[0].x - (GUARD_DOORS[i].x + (g.leaf * GUARD_DOORS[i].w) / 4))).toBeLessThan(0.01);
      });
    const things: [() => number, (v: number) => void, number][] = [
      ...h.plant.stations.flatMap((st, i) => st.robots.map((r): [() => number, (v: number) => void, number] => [() => r.fault, (v) => (r.fault = v), z.stations[i].door])),
      ...h.plant.feeders.map((f): [() => number, (v: number) => void, number] => [() => f.jam, (v) => (f.jam = v), z.feeders[f.id].door]),
    ];
    for (const [get, set, door] of things) {
      opened.length = 0;
      set(8);
      for (let t = 0; get() > 0 && t < 120; t += DT) h.run(DT, watch);
      expect(get()).toBe(0);
      h.run(3, watch);
      expect(opened).toEqual([door]);
      expect(h.plant.guards.every((g) => g.k === 0)).toBe(true);
    }
  }, 30_000);

  test('nothing is worked off until the door is open', () => {
    const h = hall();
    calm(h.s);
    h.plant.feeders[0].jam = 10;
    h.run(40, () => {
      if (h.plant.attended.length) expect(h.plant.guards[zones(LINE).feeders.bodies.door].k).toBe(1);
    });
    expect(h.plant.feeders[0].jam).toBe(0);
  });

  test('the robots behind an open door stand still, the others go on', () => {
    const s = new Simulation({ seed: 5, shift: 'night', cfg: steadyConfig() });
    s.command({ type: 'start' });
    s.advance(90);
    s.command({ type: 'fault', target: 'EM14B' });
    const z = zones(LINE);
    const door = z.stations[LINE.stations.findIndex((d) => d.id === 'EM14B')].door;
    const behind = s.state.plant.stations.filter((_, i) => z.stations[i].door === door).flatMap((x) => x.robots);
    const others = s.state.plant.stations.filter((_, i) => z.stations[i].door !== door).flatMap((x) => x.robots);
    const pose = (rs: typeof behind) => JSON.stringify(rs.map((r) => [r.a, r.r, r.z]));
    let open = 0;
    let moved = 0;
    let elsewhere = 0;
    for (let t = 0; t < 280; t += 0.01) {
      const was = s.state.plant.guards[door].k > 0;
      const [a, b] = [pose(behind), pose(others)];
      s.advance(0.01);
      if (!was || s.state.plant.guards[door].k === 0) continue;
      open++;
      if (pose(behind) !== a) moved++;
      if (pose(others) !== b) elsewhere++;
    }
    expect(behind.length).toBe(4);
    expect(open).toBeGreaterThan(1000);
    expect(moved).toBe(0);
    expect(elsewhere).toBeGreaterThan(100);
    // Opening and shutting is reported once each, with the same device.
    const doors = s.drainEvents().filter((e) => e.kind === 'door');
    expect(doors.map((e) => [e.device, e.open])).toEqual([
      [`${LINE.id}-UN01-${GUARD_DOORS[door].id}`, true],
      [`${LINE.id}-UN01-${GUARD_DOORS[door].id}`, false],
    ]);
  }, 30_000);

  test('the half that opens is the one in front of what needs fixing', () => {
    const z = zones(LINE);
    const half = (a: { door: number; leaf: number }) => `${GUARD_DOORS[a.door].cell} ${a.leaf}`;
    // The infeed's two arms and bowls stand side by side; the housing bowl is left of the dial.
    expect([z.robots['EM11-BODY'], z.feeders.bodies].map(half)).toEqual(['UN01 -1', 'UN01 -1']);
    expect([z.robots['EM11-SPRING'], z.feeders.springs].map(half)).toEqual(['UN01 1', 'UN01 1']);
    expect(half(z.feeders.housings)).toBe('UN02 -1');
    expect(half(z.alarms.dialJam)).toBe('UN02 1');
  });

  test('no cup is filled behind an open door, and the interlock shows during an E-stop too', () => {
    const s = new Simulation({ seed: 4, shift: 'night', cfg: steadyConfig() });
    s.command({ type: 'start' });
    s.advance(60);
    s.command({ type: 'fault', target: 'EM14B' });
    const i = LINE.stations.findIndex((d) => d.id === 'EM14C');
    const door = zones(LINE).stations[i].door;
    const cups = () => JSON.stringify(s.state.plant.distribution.cups);
    // Parts are at hand and the cups are empty, so they would be filled at once.
    for (let t = 0; t < 60 && s.state.plant.guards[door].k < 1; t += 0.01) s.advance(0.01);
    for (const c of s.state.plant.distribution.cups) Object.assign(c, { full: false, filling: 0, sr: null });
    const before = cups();
    s.advance(5);
    expect(s.state.plant.guards[door].k).toBe(1);
    expect(cups()).toBe(before);
    s.command({ type: 'abort' });
    s.advance(1);
    expect(s.frame().stations[i].status).toBe('doorOpen');
  }, 30_000);
});

describe('the finished trays', { timeout: 60_000 }, () => {
  test('are collected through the last guard door, carried to the cart, and wheeled out when it is full', () => {
    const h = hall('night', 5);
    const { s, plant } = h;
    plant.trayLine.waiting = LINE.trays.callAt;
    s.cart.trays = 12;
    let opened = false;
    let carried = 0;
    h.run(90, () => {
      opened ||= plant.guards[7].k === 1;
      carried = Math.max(carried, ...s.list.map((p) => p.carry));
      // In their hands, on the stack or on the cart: never lost.
      if (s.cart.at === 'place') expect(plant.trayLine.waiting + s.list.reduce((n, p) => n + p.carry, 0) + s.cart.trays).toBe(12 + LINE.trays.callAt);
    });
    expect(opened).toBe(true);
    expect(carried).toBe(LINE.trays.callAt);
    expect(plant.guards[7].k).toBe(0);
    const been = new Set<string>();
    h.run(900, () => been.add(s.cart.at));
    expect([...been].sort()).toEqual(['out', 'place', 'pushed']);
    expect(s.cart).toEqual({ at: 'place', trays: 0 });
    expect(s.list.map((p) => p.id).sort()).toEqual(crew('night'));
  });

  test('the cart comes back, and nobody is lost, however the shifts change while it is wheeled out', () => {
    const SHIFTS: Shift[] = ['day', 'evening', 'night'];
    for (let seed = 0; seed < 12; seed++) {
      const h = hall('night', seed);
      const { s } = h;
      s.cart.trays = 18;
      // Change the shift (twice) at different moments of fetching it, pushing it and being out with it.
      let n = 0;
      h.run(90 + seed * 5);
      for (let t = 0; t < 600 && s.cart.at === 'place'; t++) h.run(0.5);
      h.run(seed * 2.5);
      h.shift(SHIFTS[seed % 2]);
      h.run(seed % 3 === 0 ? 5 : 60);
      h.shift(SHIFTS[(seed + 1) % 3]);
      for (; n < 60 && !(s.cart.at === 'place' && s.cart.trays === 0 && s.handover === null); n++) h.run(30);
      expect({ seed, cart: s.cart }).toEqual({ seed, cart: { at: 'place', trays: 0 } });
      const all = [...s.list, ...s.out, ...s.entering].map((p) => p.id).sort();
      expect({ seed, all }).toEqual({ seed, all: crew(SHIFTS[(seed + 1) % 3]) });
      for (const p of s.list) expect(Number.isFinite(p.x + p.y + p.v + p.walked)).toBe(true);
    }
  });

  test('if nobody collects them, the stack fills up and the tray line waits', () => {
    const s = new Simulation({ seed: 2, cfg: steadyConfig((c) => (c.traySize = 4)) });
    s.command({ type: 'start' });
    s.state.people.list = [];
    s.advance(900);
    const { trayLine } = s.state.plant;
    expect(trayLine.waiting).toBe(LINE.trays.room);
    expect(trayLine.trays.length).toBeGreaterThan(0);
    const { good } = s.state.mes;
    s.advance(60);
    expect(s.state.mes.good).toBeLessThanOrEqual(good + 4);
  });
});
