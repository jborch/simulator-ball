import { describe, expect, test } from 'vitest';
import { parseToHost } from '../server/validate';
import { CAMERAS } from '../view/cameras';
import { LINE } from './config';
import { ODDITY_KINDS, ODDITY_TEXT, SPOTS, leaveDoor, tidy } from './oddities';
import { Simulation } from './simulation';
import { sendTo, steadyConfig } from './testing';
import type { SimEvent } from './types';
import { checkCall } from './warnings';

function sim(seed = 8): Simulation {
  const s = new Simulation({ seed, cfg: steadyConfig(), epochMs: Date.UTC(2026, 10, 20, 8), shift: 'evening' });
  s.state.people.list.forEach((p) => (p.until = 1e9));
  s.command({ type: 'start' });
  s.advance(60);
  s.drainEvents();
  return s;
}
const list = (s: Simulation) => s.state.plant.oddities.list;
const codes = (events: SimEvent[]) => events.flatMap((e) => (e.kind === 'station' ? [e.code] : []));
function until(s: Simulation, done: () => boolean, limit: number, step = 0.1): boolean {
  for (let t = 0; t < limit; t += step) {
    if (done()) return true;
    s.advance(step);
  }
  return done();
}

describe('harmless oddities', { timeout: 90_000 }, () => {
  test('each kind can be put in view of every camera, where there is room for it', () => {
    const s = sim();
    for (const { mount } of CAMERAS) {
      for (const kind of ['tool', 'cloth', 'tape', 'smudge'] as const) {
        expect(s.command({ type: 'oddity', kind, station: mount.station }), `${kind} ${mount.station}`).toBe(true);
        expect(list(s).at(-1)).toMatchObject({ kind, station: mount.station });
      }
    }
    // Two spots at each station, for the tools and cloths together; one strip of tape.
    expect(s.command({ type: 'oddity', kind: 'tool', station: 'EM40' })).toBe(false);
    expect(s.command({ type: 'oddity', kind: 'tape', station: 'EM40' })).toBe(false);
    const spots = list(s).flatMap((x) => (x.spot === undefined ? [] : [x.spot]));
    expect(new Set(spots).size).toBe(SPOTS.length);
    expect(s.frame().oddities.length).toBe(list(s).length);
  });

  test('they do nothing to the line, and nothing about them is reported', () => {
    const runs = [false, true].map((odd) => {
      const s = sim();
      if (odd) for (const kind of ODDITY_KINDS) s.command({ type: 'oddity', kind });
      s.advance(400);
      return { good: s.state.mes.good, movers: s.state.plant.movers.map((m) => m.s), codes: codes(s.drainEvents()), n: list(s).length };
    });
    expect(runs[1].n).toBeGreaterThan(0);
    expect(runs[1]).toMatchObject({ good: runs[0].good, movers: runs[0].movers, codes: [] });
  });

  test('someone sent to look finds nothing wrong: they take it along, and it counts as needless', () => {
    const s = sim();
    s.command({ type: 'oddity', kind: 'tool', station: 'EM60' });
    const x = list(s)[0];
    s.drainOddities();
    const w = sendTo(s, 'EM60');
    expect(w).toMatchObject({ door: x.door, leaf: x.leaf });
    expect(until(s, () => list(s).length === 0, 90)).toBe(true);
    expect(s.drainOddities()).toMatchObject([{ event: 'end', how: 'tidied', oddity: { kind: 'tool', station: 'EM60' } }]);
    expect(w).toMatchObject({ result: 'nothingFound', note: `Nothing wrong. Only: ${ODDITY_TEXT.tool}` });
    expect(s.state.plant.incidents).toMatchObject({ stops: 0, averted: 0 });
  });

  test('sent to a station with something really wrong, they see to that', () => {
    const s = sim();
    s.command({ type: 'oddity', kind: 'smudge', station: 'EM40' });
    s.command({ type: 'incident', kind: 'oilLeak', station: 'EM40', seconds: 60 });
    s.advance(20);
    const w = sendTo(s, 'EM40');
    expect(until(s, () => s.state.plant.incidents.averted === 1, 90)).toBe(true);
    s.advance(0.1);
    expect(w.result).toBe('fixed');
  });

  test('cleaning takes away cloths, tools and hand prints; tape stays until the service', () => {
    const s = sim();
    for (const kind of ['tool', 'smudge', 'tape'] as const) s.command({ type: 'oddity', kind, station: 'EM14B' });
    const { door } = list(s).find((x) => x.kind === 'tape')!;
    for (const x of list(s)) x.door = door;
    tidy(s.state.plant, door, 'clean');
    expect(list(s).map((x) => x.kind)).toEqual(['tape']);
    tidy(s.state.plant, door, 'service');
    expect(list(s)).toEqual([]);
  });

  test('what a service puts right stays so when someone goes on to look at something else behind the same half of the door', () => {
    const s = sim();
    s.command({ type: 'oddity', kind: 'tape', station: 'EM14B' });
    const { door } = list(s)[0];
    s.command({ type: 'maintain', door: `DOOR${door + 1}`, job: 'service' });
    expect(until(s, () => s.state.plant.attended.includes(`service-${door}`), 120)).toBe(true);
    const w = sendTo(s, 'EM14B');
    w.leaf = s.state.plant.guards[door].leaf;
    expect(until(s, () => s.state.plant.attended.includes(checkCall(w)), 200)).toBe(true);
    expect(s.state.plant.guards[door].k).toBe(1);
    expect(list(s)).toEqual([]);
  });

  test('things are only left behind the half of the door that was open', () => {
    const s = sim();
    s.state.plant.oddities.natural = true;
    s.cfg.faults.enabled = true;
    s.cfg.oddities.leave = { tool: { repair: 1 }, cloth: { repair: 1 }, tape: { repair: 1 }, smudge: { repair: 1 } };
    for (let door = 0; door < 8; door++) {
      for (const leaf of [-1, 1] as const) {
        const before = list(s).length;
        leaveDoor(s.state.plant, s.cfg, door, leaf, 'EM40');
        for (const x of list(s).slice(before)) expect(x).toMatchObject({ door, leaf });
      }
    }
    expect(new Set(list(s).filter((x) => x.kind === 'tape').map((x) => x.station)).size).toBe(5);
  });

  test('operators leave things behind where they have just worked, as they shut the door', () => {
    const cfg = steadyConfig((c) => {
      c.faults.enabled = true;
      Object.assign(c.faults, { feederJamPerPart: 0, robotMtbf: 1e9, dialJamPerIndex: 0, orienterMtbf: 1e9, pressOverload: 0, labelRoll: 1e6, trayStack: 1e6 });
      c.incidents.perHour = { gradual: 1e-9, sudden: 1e-9 };
      c.oddities.leave = { tool: { repair: 1 }, cloth: {}, tape: {}, smudge: {} };
      c.oddities.lotEvery = 1e9;
    });
    const s = new Simulation({ seed: 3, cfg, shift: 'evening', maintenance: false });
    s.command({ type: 'start' });
    s.advance(60);
    s.command({ type: 'fault', target: 'EM40' });
    expect(until(s, () => s.state.plant.attended.includes('EM40'), 60)).toBe(true);
    expect(list(s)).toEqual([]);
    expect(until(s, () => list(s).length > 0, 120, 0.01)).toBe(true);
    const x = list(s)[0];
    const { guards } = s.state.plant;
    expect(x).toMatchObject({ kind: 'tool', station: 'EM40', leaf: guards[x.door].leaf });
    // Someone stands there, and the door hasn't shut yet.
    expect(guards[x.door].k).toBeGreaterThan(0.9);
    expect(s.state.people.list.some((p) => p.goal.type === 'call' && p.goal.door === x.door && p.path.length === 0)).toBe(true);
    // Off: nothing is left behind.
    s.command({ type: 'oddities', natural: false });
    s.command({ type: 'fault', target: 'EM11-BODY' });
    s.advance(200);
    expect(list(s).filter((y) => y.station === 'EM11')).toEqual([]);
  });

  test('an odd batch of housings goes through the whole line like any other, and is over when the last has left', () => {
    const s = sim();
    s.cfg.oddities.lot = [12, 12];
    s.cfg.trays.callAt = 1;
    s.command({ type: 'oddity', kind: 'lot' });
    expect(s.command({ type: 'oddity', kind: 'lot' })).toBe(false);
    const seen = { feeder: 0, dial: 0, robot: 0, mover: 0, tray: 0, line: 0, stack: 0 };
    const over = until(
      s,
      () => {
        const f = s.frame();
        seen.feeder = Math.max(seen.feeder, f.feeders.find((x) => x.id === LINE.dial.feeder)!.odd?.length ?? 0);
        seen.dial = Math.max(seen.dial, f.dial.odd.length);
        seen.robot = Math.max(seen.robot, f.stations.flatMap((x) => x.robots).filter((r) => r.odd).length);
        seen.mover = Math.max(seen.mover, f.movers.filter((m) => m.odd).length);
        seen.tray = Math.max(seen.tray, f.tray.odd.length);
        seen.line = Math.max(seen.line, f.tray.lineOdd.flat().length);
        seen.stack = Math.max(seen.stack, f.tray.topOdd.length);
        // Only pens with a housing can have an odd one, and only as many as came.
        for (const m of f.movers) if (m.odd) expect(m.parts).toContain('housing');
        return list(s).length === 0;
      },
      1500,
      0.5,
    );
    expect(over).toBe(true);
    for (const [where, n] of Object.entries(seen)) expect(n, where).toBeGreaterThan(0);
    expect(seen.tray).toBeLessThanOrEqual(12);
    expect(s.drainOddities().map((c) => [c.event, c.how])).toEqual([['start', undefined], ['end', 'gone']]);
  });

  test('a batch is not over while its last housing is being put on the dial, or lies on the belt in a fallen pen', () => {
    const s = sim();
    s.cfg.oddities.lot = [1, 1];
    s.cfg.incidents.strike.loosePen = 0;
    s.cfg.incidents.strike.emptyMover = 0;
    s.command({ type: 'oddity', kind: 'lot' });
    let loading = false;
    expect(
      until(
        s,
        () => {
          const job = s.state.plant.dial.jobs.load;
          loading ||= job !== null && job !== 'done' && !!job.odd;
          expect(list(s).length).toBe(1);
          return s.state.plant.movers.some((m) => m.load?.odd);
        },
        400,
        0.05,
      ),
    ).toBe(true);
    expect(loading).toBe(true);
    // It falls out of its mover onto the belt.
    const { plant } = s.state;
    const m = plant.movers.find((x) => x.load?.odd)!;
    plant.incidents.list.push({ id: 900, kind: 'loosePen', t: plant.t, station: 'EM41', k: 1, growth: 0, breaks: 1, work: 3, angle: 0, s: m.s, offset: 0, parts: [...m.load!.parts], odd: true });
    m.load = null;
    s.advance(1);
    expect(list(s).length).toBe(1);
    expect(s.frame().incidents[0].odd).toBe(true);
    plant.incidents.list = [];
    s.advance(0.1);
    expect(list(s)).toEqual([]);
  });

  test('a pen that falls out of its mover keeps the shade of its housing', () => {
    const s = sim();
    s.advance(60);
    for (const m of s.state.plant.movers) if (m.load) m.load.odd = true;
    for (let i = 0; i < 8 && !s.state.plant.incidents.list.some((x) => x.kind === 'loosePen'); i++) s.command({ type: 'incident', kind: 'emptyMover', station: 'EM60' });
    const pen = s.state.plant.incidents.list.find((x) => x.kind === 'loosePen')!;
    expect(pen.odd).toBe(true);
  });
});

test('viewer commands for oddities are checked', () => {
  const parse = (command: unknown) => parseToHost(JSON.stringify({ type: 'command', command, origin: 't' }));
  expect(parse({ type: 'oddity', kind: 'tape', station: 'EM40', x: 1 })).toEqual({ type: 'command', origin: 't', command: { type: 'oddity', kind: 'tape', station: 'EM40' } });
  expect(parse({ type: 'oddities', natural: true })).not.toBeNull();
  for (const bad of [{ type: 'oddity', kind: 'jam' }, { type: 'oddity' }, { type: 'oddity', kind: 'tool', station: 4 }, { type: 'oddities' }]) expect(parse(bad)).toBeNull();
});
