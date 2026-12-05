import { describe, expect, test } from 'vitest';
import { parseToHost } from '../server/validate';
import { CAMERAS } from '../view/cameras';
import { GRADUAL_KINDS, type GradualKind, INCIDENT_KINDS, type IncidentChange, type IncidentKind, PEN_LENGTH, doorAt } from './incidents';
import { standAt } from './guards';
import { cameraOf } from './apart';
import { LINE } from './config';
import { Simulation } from './simulation';
import { sendTo, steadyConfig } from './testing';
import { forward, trackLength } from './track';
import type { Shift, SimEvent } from './types';

function sim(seed = 8): Simulation {
  const s = new Simulation({ seed, cfg: steadyConfig(), epochMs: Date.UTC(2026, 10, 20, 8), shift: 'night' });
  s.command({ type: 'start' });
  s.advance(90); // pens on the movers all round the loop
  s.drainEvents();
  return s;
}

const list = (s: Simulation) => s.state.plant.incidents.list;
const codes = (events: SimEvent[]) => events.flatMap((e) => (e.kind === 'station' ? [e.code] : []));
/** Advances until something is the case; false if it isn't in `limit` seconds. */
function until(s: Simulation, done: () => boolean, limit: number, step = 0.1): boolean {
  for (let t = 0; t < limit; t += step) {
    if (done()) return true;
    s.advance(step);
  }
  return done();
}

// Each test simulates a few minutes of the line: allow for a busy machine running tests in parallel.
describe('visible incidents', { timeout: 60_000 }, () => {
  test('a jammed mover stays put while the movers behind it close up, until an operator frees it through a guard door', () => {
    const s = sim();
    expect(s.command({ type: 'incident', kind: 'jam', station: 'EM41' })).toBe(true);
    const inc = list(s)[0];
    const L = trackLength(s.cfg.track);
    const stuck = s.state.plant.movers.find((m) => m.id === inc.moverId)!;
    const behind = s.state.plant.movers[(s.state.plant.movers.indexOf(stuck) - 1 + 32) % 32];
    const at = stuck.s;
    s.advance(7);
    // The PLC takes a while to miss it.
    expect(codes(s.drainEvents())).toEqual([]);
    expect(until(s, () => s.state.plant.attended.includes(`jam-${stuck.id}`), 60)).toBe(true);
    expect(stuck.s).toBe(at);
    expect(forward(behind.s, stuck.s, L) - s.cfg.mover.length).toBeLessThan(0.001);
    const events = s.drainEvents();
    expect(codes(events)).toEqual(['moverJam']);
    expect(events.some((e) => e.kind === 'door' && e.open)).toBe(true);
    expect(until(s, () => list(s).length === 0, 150)).toBe(true);
    s.advance(5);
    expect(stuck.s).not.toBe(at);
    const after = s.drainEvents();
    expect(codes(after)).toEqual(['moverJamCleared']);
    expect(after.some((e) => e.kind === 'door' && !e.open)).toBe(true);
  });

  test('a loose pen rides the belt between two movers, which it keeps apart', () => {
    const s = sim();
    expect(s.command({ type: 'incident', kind: 'loosePen', station: 'EM11' })).toBe(true);
    const inc = list(s)[0];
    const L = trackLength(s.cfg.track);
    const clear = s.cfg.mover.length / 2 + PEN_LENGTH / 2 - 1e-6;
    const s0 = inc.s!;
    let moved = false;
    for (let t = 0; t < 60 && list(s).includes(inc); t += 0.1) {
      s.advance(0.1);
      moved ||= inc.s !== s0;
      // Never under a mover.
      for (const m of s.state.plant.movers) expect(Math.min(forward(m.s, inc.s!, L), forward(inc.s!, m.s, L))).toBeGreaterThan(clear);
    }
    expect(moved).toBe(true);
  });

  test('a loose pen that catches on a gate makes a mover stick; freeing the mover takes the pen away too', () => {
    const s = sim();
    s.cfg.incidents.strike.loosePen = 1;
    s.state.people.list.forEach((p) => (p.until = 1e9)); // nobody walks about and sees it first
    s.command({ type: 'incident', kind: 'loosePen', station: 'EM12' });
    const pen = list(s)[0];
    expect(until(s, () => !!pen.stop, 120)).toBe(true);
    const jam = list(s).find((x) => x.kind === 'jam')!;
    expect(pen.stop).toBe(`jam-${jam.moverId}`);
    expect(until(s, () => list(s).length === 0, 180)).toBe(true);
    expect(s.drainIncidents().map((c) => [c.event, c.incident.kind, c.how ?? ''])).toEqual([
      ['start', 'loosePen', ''],
      ['stop', 'loosePen', ''],
      ['start', 'jam', ''],
      ['end', 'jam', 'repaired'],
      ['end', 'loosePen', 'repaired'],
    ]);
  });

  test('an operator looking in sees a pen on the belt, waits for it at a door and holds the belt to take it', () => {
    const s = sim();
    s.cfg.incidents.strike.loosePen = 0;
    s.command({ type: 'incident', kind: 'loosePen', station: 'EM14B' });
    // The night shift walks the line all the time.
    expect(until(s, () => !!list(s)[0]?.seen, 900)).toBe(true);
    expect(until(s, () => s.state.plant.beltHeld, 200)).toBe(true);
    s.advance(1);
    expect(s.state.plant.beltSpeed).toBe(0);
    expect(s.state.plant.guards.some((g) => g.k > 0)).toBe(true);
    expect(until(s, () => list(s).length === 0, 60)).toBe(true);
    s.advance(3);
    expect(s.state.plant.beltHeld).toBe(false);
    expect(s.state.plant.beltSpeed).toBeCloseTo(0.25);
    expect(s.state.plant.incidents).toMatchObject({ stops: 0, averted: 1 });
    expect(codes(s.drainEvents())).toEqual([]);
  });

  test('a pen that falls out of its mover lands on the belt behind it; pen incidents end at unload', () => {
    const s = sim();
    s.cfg.incidents.strike.emptyMover = 0;
    expect(s.command({ type: 'incident', kind: 'emptyMover', station: 'EM40' })).toBe(true);
    const [empty, pen] = list(s);
    expect(empty.kind).toBe('emptyMover');
    // The pen lands behind the mover if there's room (else it falls out of sight).
    if (pen) {
      expect(pen.kind).toBe('loosePen');
      expect(pen.parts).toEqual(s.state.plant.movers.find((m) => m.id === empty.moverId)!.load!.parts);
    }
    // A lap is well under 5 minutes, and the pen is unloaded on the way.
    s.advance(300);
    expect(list(s).some((x) => x.id === empty.id)).toBe(false);
    expect(s.drainIncidents().find((c) => c.event === 'end' && c.incident.id === empty.id)?.how).toBe('gone');
  });

  test('a robot that runs into a tilted pen stops, and the repair puts the pen right', () => {
    const s = sim();
    s.cfg.incidents.strike.tiltedPen = 1;
    s.command({ type: 'incident', kind: 'tiltedPen', station: 'EM40' });
    const inc = list(s)[0];
    expect(until(s, () => !!inc.stop, 120)).toBe(true);
    s.advance(0.05);
    expect(codes(s.drainEvents())).toEqual(['axisFault']);
    expect(until(s, () => list(s).length === 0, 360)).toBe(true);
    expect(s.state.plant.incidents).toMatchObject({ stops: 1, averted: 0 });
  });

  test('a missing spring picks a pen whose spring is still in view (no housing yet)', () => {
    const s = sim();
    expect(s.command({ type: 'incident', kind: 'missingSpring', station: 'EM14B' })).toBe(true);
    const m = s.state.plant.movers.find((x) => x.id === list(s)[0].moverId)!;
    expect(m.load!.parts).toContain('spring');
    expect(m.load!.parts).not.toContain('housing');
  });

  test('until one stops something, the line notices nothing: no events, no alarms and the same production', () => {
    const a = sim();
    const b = sim();
    for (const x of [a, b]) x.cfg.incidents.strike = { droppedPart: 0, tiltedPen: 0, emptyMover: 0, missingSpring: 0, loosePen: 0 };
    // Nor does anyone look in and find the part on the mover.
    for (const x of [a, b]) x.state.people.list = [];
    for (const kind of ['droppedPart', 'missingSpring', 'tiltedPen', 'emptyMover', 'looseHose', 'oilLeak', 'trayStack'] as const) {
      expect(a.command({ type: 'incident', kind, station: 'EM40', ...(kind === 'droppedPart' ? {} : { seconds: 3600 }) })).toBe(true);
    }
    // emptyMover's pen may land on the belt and keep movers apart: leave it out of this comparison.
    a.state.plant.incidents.list = list(a).filter((x) => x.kind !== 'loosePen');
    expect(a.drainEvents()).toEqual([]);
    expect(a.frame().incidents.length).toBe(7);
    a.advance(120);
    b.advance(120);
    expect(a.state.mes.good).toBe(b.state.mes.good);
    expect(a.state.plant.alarms).toEqual(b.state.plant.alarms);
  });

  const STOPS: Record<GradualKind, string> = {
    looseHose: 'axisFault', oilLeak: 'axisFault', looseGripper: 'axisFault', debris: 'pressOverload', crookedPart: 'feederJam',
    labelWeb: 'dialJam', trayStack: 'trayJam', dragging: 'moverJam', beltSplice: 'beltFault',
  };
  test.each(GRADUAL_KINDS)('%s develops while the line runs, stops it, and is gone with the repair', (kind) => {
    const s = sim();
    // A nearly full tray, so that the destacker soon has to bring a new one.
    s.state.plant.tray.count = 28;
    s.state.plc.tray.count = 28;
    expect(s.command({ type: 'incident', kind, station: 'EM40', seconds: 60 })).toBe(true);
    const inc = list(s)[0];
    expect(inc.k).toBe(0);
    s.advance(30);
    expect(inc.k).toBeCloseTo(0.5, 1);
    expect(codes(s.drainEvents())).toEqual([]);
    expect(until(s, () => !!inc.stop, 300)).toBe(true);
    expect(inc.k).toBeGreaterThanOrEqual(inc.breaks);
    expect(until(s, () => codes([...s.state.mes.events]).length > 0, 15)).toBe(true);
    expect(codes(s.drainEvents())).toEqual([STOPS[kind]]);
    expect(until(s, () => list(s).length === 0, 300)).toBe(true);
    s.advance(1);
    expect(codes(s.drainEvents())).toContain(`${STOPS[kind]}Cleared`);
    const log = s.drainIncidents().filter((c) => c.incident.id === inc.id);
    expect(log.map((c) => c.event)).toEqual(['start', 'develop', 'develop', 'develop', 'stop', 'end']);
    expect(log.at(-1)!.how).toBe('repaired');
    // And the line runs again.
    const good = s.state.mes.good;
    s.advance(60);
    expect(s.state.plant.beltSpeed).toBeGreaterThan(0.2);
    expect(s.state.mes.good).toBeGreaterThan(good);
  });

  test.each(INCIDENT_KINDS.filter((k) => k !== 'jam'))('%s: someone sent to look in time puts it right, and nothing stops', (kind) => {
    const s = sim();
    s.cfg.incidents.strike = { droppedPart: 0, tiltedPen: 0, emptyMover: 0, missingSpring: 0, loosePen: 0 };
    s.state.people.list.forEach((p) => (p.until = 1e9));
    expect(s.command({ type: 'incident', kind, station: 'EM14B', seconds: 600 })).toBe(true);
    const inc = list(s)[0];
    s.advance(kind === 'loosePen' ? 8 : inc.growth > 0 ? 120 : 0);
    s.drainIncidents();
    // Where its camera sees it now.
    const at = inc.moverId !== undefined ? s.state.plant.movers[inc.moverId - 1].s : inc.kind === 'beltSplice' ? s.state.plant.splice : (inc.s ?? s.cfg.stations.find((d) => d.id === inc.station)!.s);
    const L = trackLength(s.cfg.track);
    const near = s.cfg.stations.reduce((a, b) => (Math.min(forward(b.s, at, L), forward(at, b.s, L)) < Math.min(forward(a.s, at, L), forward(at, a.s, L)) ? b : a));
    const w = sendTo(s, near.id);
    expect(inc.seen).toBeDefined();
    expect(until(s, () => !list(s).includes(inc), 200)).toBe(true);
    const end = s.drainIncidents().find((c) => c.event === 'end' && c.incident.id === inc.id)!;
    expect(w.result ?? 'nothingFound').toBe(end.how === 'fixed' ? 'fixed' : 'nothingFound');
    // (A pen may be unloaded before it comes by the door.)
    expect(['tiltedPen', 'emptyMover', 'missingSpring'].includes(kind) ? ['fixed', 'gone'] : ['fixed']).toContain(end.how);
    expect(codes(s.drainEvents()).filter((c) => !c.startsWith('warning'))).toEqual([]);
    expect(s.state.plant.incidents.stops).toBe(0);
  });

  test('someone sent to a station where nothing is wrong has a look inside and shuts the door again', () => {
    const s = sim();
    const w = sendTo(s, 'EM15');
    expect(until(s, () => s.state.plant.guards[3].k === 1, 60)).toBe(true);
    expect(until(s, () => s.state.plant.guards[3].k === 0 && w.state === 'closed', 120)).toBe(true);
  });

  test('a stop goes before a look: whoever waits for something to come by goes to the stop', () => {
    const s = sim();
    s.state.people.list.splice(1); // one operator
    s.cfg.incidents.strike.droppedPart = 0;
    s.command({ type: 'incident', kind: 'droppedPart', station: 'EM11' });
    const inc = list(s)[0];
    sendTo(s, 'EM11');
    expect(inc.seen).toBeDefined();
    s.advance(1);
    const p = s.state.people.list[0];
    expect(p.goal).toMatchObject({ type: 'call', id: `incident-${inc.id}`, stop: false });
    s.command({ type: 'fault', target: 'EM60' });
    s.advance(0.1);
    expect(p.goal).toMatchObject({ type: 'call', id: 'EM60' });
  });

  test('someone waiting at a door makes room for who comes to a stop there', () => {
    const s = sim();
    const [a, b] = s.state.people.list;
    for (const p of [a, b]) p.until = 1e9;
    s.command({ type: 'incident', kind: 'beltSplice', station: 'EM11', seconds: 3600 });
    const inc = list(s)[0];
    inc.k = 0.5;
    inc.seen = { door: 0, leaf: -1, waited: 0 };
    expect(until(s, () => [a, b].some((p) => p.goal.type === 'call' && p.path.length === 0 && p.v === 0 && p.sit === 0), 60)).toBe(true);
    const waiting = [a, b].find((p) => p.goal.type === 'call')!;
    // The belt stops with the splice elsewhere, and the other operator comes by in the aisle, nearer to the other half of the door.
    const other = waiting === a ? b : a;
    s.command({ type: 'hold' });
    until(s, () => s.state.plant.beltSpeed === 0, 60);
    s.state.plant.splice = 8;
    const at = { door: 0, leaf: 1 as const, ...standAt(0, 1) };
    Object.assign(other, { x: at.x, y: 2.8, sit: 0, v: 0, wait: 0, path: [], heading: -Math.PI / 2, goal: { type: 'look', ...at } });
    s.state.plant.stations[0].robots[1].fault = 20;
    s.advance(0.1);
    expect(other.goal).toMatchObject({ type: 'call', id: 'EM11-SPRING' });
    expect(waiting.goal.type).not.toBe('call');
    expect(until(s, () => s.state.plant.stations[0].robots[1].fault === 0, 40)).toBe(true);
  });

  test('a pen that has fallen out is never packed: the checks reject the mover, or the packing robot stops on it', () => {
    for (const station of ['EM14B', 'EM40', 'EM50', 'EM60']) {
      const s = sim();
      s.cfg.incidents.strike.emptyMover = 0;
      s.state.people.list.forEach((p) => (p.until = 1e9));
      s.advance(60);
      s.command({ type: 'incident', kind: 'emptyMover', station });
      const inc = list(s)[0];
      const m = s.state.plant.movers[inc.moverId! - 1];
      const { srId } = m.load!;
      const { status } = m.tag;
      expect(until(s, () => !list(s).includes(inc), 400)).toBe(true);
      const how = s.drainIncidents().find((c) => c.event === 'end' && c.incident.id === inc.id)!.how;
      if (how === 'gone') {
        // Rejected with an empty gripper: recorded as a reject, not packed.
        s.advance(10);
        const records = s.drainEvents().filter((e) => e.kind === 'processed' && e.scopedId === srId);
        expect(records.some((e) => e.kind === 'processed' && e.properties?.['Reject Cause'])).toBe(true);
      } else {
        // Put back by whoever came to the robot; the one on the belt is gone too.
        expect(how).toBe('repaired');
        expect(status).toBe('ok');
        expect(list(s).some((x) => x.id === inc.pen)).toBe(false);
      }
    }
  });

  test('a pen without its spring fails the next check', () => {
    const s = sim();
    s.cfg.incidents.strike.missingSpring = 0;
    s.command({ type: 'incident', kind: 'missingSpring', station: 'EM14B' });
    const m = s.state.plant.movers[list(s)[0].moverId! - 1];
    expect(until(s, () => m.tag.status === 'nok', 120)).toBe(true);
    expect(until(s, () => list(s).length === 0, 120)).toBe(true);
  });

  test('a stopped belt is mended through the half door where the splice has come to rest', () => {
    for (const at of [0.6, 0.68, 1.4, 5.0, 9.9]) {
      const s = sim();
      s.state.plant.splice = at;
      s.command({ type: 'fault', target: 'BELT' });
      expect(until(s, () => s.state.plant.attended.includes('belt'), 60)).toBe(true);
      const { door, leaf } = doorAt(s.cfg, s.state.plant.splice);
      expect(s.state.plant.guards[door]).toMatchObject({ k: 1, leaf });
    }
  });

  test('a mover stuck during an E-stop can be freed by someone sent to look; each jam is reported and cleared once', () => {
    const s = sim();
    s.command({ type: 'abort' });
    s.command({ type: 'incident', kind: 'jam', station: 'EM41' });
    const { moverId } = list(s)[0];
    s.advance(30);
    expect(list(s)).toHaveLength(1);
    const w = sendTo(s, 'EM41');
    expect(until(s, () => w.state === 'closed', 300)).toBe(true);
    expect(w.result).toBe('fixed');
    s.command({ type: 'reset' });
    s.command({ type: 'start' });
    s.advance(5);
    s.drainEvents();
    s.drainIncidents();
    // The same mover twice, the second time right after it was freed.
    const again = () => {
      const p = s.state.plant;
      const inc = { ...structuredClone(jam), id: p.incidents.nextId++ };
      p.incidents.list.push(inc);
    };
    const jam = { id: 0, kind: 'jam' as const, t: 0, station: 'EM41', k: 1, growth: 0, breaks: 1, work: 5, moverId, still: 0, angle: 0.05 };
    again();
    expect(until(s, () => list(s).length === 0, 120, 0.001)).toBe(true);
    again();
    expect(until(s, () => list(s).length === 0, 120)).toBe(true);
    s.advance(1);
    expect(codes(s.drainEvents())).toEqual(['moverJam', 'moverJamCleared', 'moverJam', 'moverJamCleared']);
    expect(s.drainIncidents().map((c) => c.event)).toEqual(['stop', 'end', 'stop', 'end']);
  });

  test('nothing breaks down behind an open door, or while someone has their hands on it', () => {
    const s = sim();
    s.command({ type: 'incident', kind: 'labelWeb', station: 'EM40', seconds: 60 });
    const inc = list(s)[0];
    s.state.people.list = [];
    expect(until(s, () => s.state.plant.dial.phase === 'index', 60, 0.01)).toBe(true);
    s.state.plant.guards[4].k = 1;
    inc.k = 0.99;
    inc.breaks = 0.8;
    // (The guards are the operators' to move: with none, the door would shut.)
    for (let i = 0; i < 300; i++) {
      s.state.plant.guards[4].k = 1;
      s.advance(0.01);
    }
    expect(inc.stop).toBeUndefined();
    s.advance(30);
    expect(inc.stop).toBe('dialJam');
  });

  test('nothing develops while the belt stands still', () => {
    const s = sim();
    s.command({ type: 'incident', kind: 'oilLeak', station: 'EM41', seconds: 100 });
    s.command({ type: 'hold' });
    until(s, () => s.state.plant.beltSpeed === 0, 60);
    const { k } = list(s)[0];
    s.advance(60);
    expect(list(s)[0].k).toBe(k);
  });

  test('they happen by themselves at about the configured rate, in view of a camera, unless turned off', () => {
    const run = (incidents: boolean) => {
      const cfg = steadyConfig((c) => {
        c.faults.enabled = true;
        c.incidents.perHour = { gradual: 60, sudden: 60 };
      });
      const s = new Simulation({ seed: 3, cfg, shift: 'day', incidents });
      s.command({ type: 'start' });
      s.advance(1200);
      return s.drainIncidents();
    };
    const log: IncidentChange[] = run(true);
    const started = log.filter((c) => c.event === 'start' && c.incident.kind !== 'jam').map((c) => c.incident);
    expect(started.length).toBeGreaterThan(15);
    expect(started.length).toBeLessThan(65);
    expect(new Set(started.map((x) => x.kind)).size).toBeGreaterThan(6);
    expect(run(false)).toEqual([]);
    expect([...steadyConfig().incidents.stations].sort()).toEqual(CAMERAS.map((c) => c.mount.station).sort());
  });

  test('a rate makes them happen that many times as often, the same way every time for the same seed', () => {
    const run = (incidentRate?: number, incidentRateShifts?: Shift[]) => {
      const cfg = steadyConfig((c) => {
        c.faults.enabled = true;
        c.incidents.perHour = { gradual: 9, sudden: 9 };
      });
      const s = new Simulation({ seed: 5, cfg, shift: 'day', incidentRate, incidentRateShifts });
      s.command({ type: 'start' });
      s.advance(600);
      return s.drainIncidents().flatMap((c) => (c.event === 'start' && c.incident.kind !== 'jam' ? [`${c.t.toFixed(3)} ${c.incident.kind} ${c.incident.station}`] : []));
    };
    const often = run(10);
    const usual = run();
    expect(often.length).toBeGreaterThan(10);
    expect(usual.length).toBeLessThan(often.length / 3);
    expect(run(10)).toEqual(often);
    // Only in the shifts it is given for: on the day shift, a night-only rate changes nothing.
    expect(run(10, ['night'])).toEqual(usual);
    expect(run(10, ['day', 'night'])).toEqual(often);
    for (const bad of [0, -1, Number.NaN, Infinity]) expect(() => new Simulation({ incidentRate: bad })).toThrow(/rate/);
  });

  test('kept apart, what comes about by itself is one at a time in view of each camera; what is injected is not held back', { timeout: 120_000 }, () => {
    const run = (incidentsApart: boolean) => {
      const cfg = steadyConfig((c) => {
        c.faults.enabled = true;
        c.incidents.perHour = { gradual: 30, sudden: 30 };
        c.oddities.leave = { tool: { repair: 1, service: 1 }, cloth: { clean: 1 }, tape: { repair: 0.5, service: 0.5 }, smudge: { repair: 0.5, other: 0.5, service: 0.5 } };
        c.oddities.lotEvery = 0.1;
      });
      const s = new Simulation({ seed: 3, cfg, shift: 'day', epochMs: Date.UTC(2026, 10, 20, 8), incidentRate: 3, incidentsApart });
      s.command({ type: 'start' });
      type Entry = { t: number; event: string; id: string; kind: string; station: string };
      const log: Entry[] = [];
      for (let t = 0; t < 900; t += 10) {
        s.advance(10);
        for (const c of s.drainIncidents()) if (c.incident.kind !== 'jam') log.push({ t: c.t, event: c.event, id: `i${c.incident.id}`, kind: c.incident.kind, station: c.incident.station });
        for (const c of s.drainOddities()) log.push({ t: c.t, event: c.event, id: `o${c.oddity.id}`, kind: c.oddity.kind, station: c.oddity.station });
      }
      // Replayed in time order (at the same moment, what ends before what starts): what else is about at that camera as each starts.
      log.sort((a, b) => a.t - b.t || Number(b.event === 'end') - Number(a.event === 'end'));
      const about = new Map<string, Entry>();
      let together = 0;
      for (const x of log) {
        if (x.event === 'end') about.delete(x.id);
        if (x.event !== 'start') continue;
        const cam = cameraOf(cfg, x.station);
        // A pen that falls out of its mover onto the belt is one with it.
        const others = [...about.values()].filter((y) => cameraOf(cfg, y.station) === cam && !(x.kind === 'loosePen' && y.kind === 'emptyMover' && y.t === x.t));
        if (others.length) together++;
        about.set(x.id, x);
      }
      const started = (prefix: string) => log.filter((x) => x.event === 'start' && x.id.startsWith(prefix)).length;
      return { together, incidents: started('i'), oddities: started('o'), log: log.map((x) => `${x.t.toFixed(3)} ${x.event} ${x.id} ${x.kind} ${x.station}`) };
    };
    const apart = run(true);
    expect(apart.together).toBe(0);
    expect(apart.incidents).toBeGreaterThan(5);
    expect(apart.oddities).toBeGreaterThan(2);
    // Without it they come together now and then; with it, the same way every time.
    expect(run(false).together).toBeGreaterThan(0);
    expect(run(true).log).toEqual(apart.log);
    // A station off camera counts with the camera nearest to it.
    expect(['EM11', 'EM14A', 'EM14C', 'EM14D', 'EM40', 'EM60'].map((d) => cameraOf(LINE, d))).toEqual(['EM11', 'EM14B', 'EM14B', 'EM14B', 'EM40', 'EM60']);

    // By hand, anything can be put anywhere.
    const s = new Simulation({ seed: 8, cfg: steadyConfig(), shift: 'night', incidentsApart: true });
    s.command({ type: 'start' });
    s.advance(90);
    expect(s.command({ type: 'incident', kind: 'oilLeak', station: 'EM40' })).toBe(true);
    expect(s.command({ type: 'incident', kind: 'tiltedPen', station: 'EM40' })).toBe(true);
    expect(s.command({ type: 'oddity', kind: 'tool', station: 'EM40' })).toBe(true);
    expect([...list(s), ...s.state.plant.oddities.list].map((x) => x.station)).toEqual(['EM40', 'EM40', 'EM40']);
  });

  test('scene commands change the lighting and seed without an event', () => {
    const s = sim();
    expect(s.command({ type: 'scene', lighting: 'night', seed: 42 })).toBe(true);
    expect(s.frame().scene).toMatchObject({ seed: 42, lighting: 'night' });
    expect(s.drainEvents()).toEqual([]);
  });

  test('viewers can only send known incidents and lightings', () => {
    const cmd = (c: object) => parseToHost(JSON.stringify({ type: 'command', command: c, origin: 'test' }));
    expect(cmd({ type: 'incident', kind: 'jam', station: 'EM41' })).toEqual({ type: 'command', command: { type: 'incident', kind: 'jam', station: 'EM41' }, origin: 'test' });
    expect(cmd({ type: 'incident', kind: 'oilLeak' satisfies IncidentKind, seconds: 60 })).toEqual({ type: 'command', command: { type: 'incident', kind: 'oilLeak', seconds: 60 }, origin: 'test' });
    expect(cmd({ type: 'incident', kind: 'fire' })).toBeNull();
    expect(cmd({ type: 'incident', kind: 'oilLeak', seconds: 0 })).toBeNull();
    expect(cmd({ type: 'warn', command: 'check', station: 'EM41', message: ' Hose\nloose ' })).toEqual({ type: 'command', command: { type: 'warn', command: 'check', station: 'EM41', message: 'Hose loose' }, origin: 'test' });
    expect(cmd({ type: 'warn', command: 'stop', station: 'EM41' })).toBeNull();
    expect(cmd({ type: 'warn', command: 'check' })).toBeNull();
    expect(cmd({ type: 'incidents', natural: 'no' })).toBeNull();
    expect(cmd({ type: 'scene', lighting: 'disco' })).toBeNull();
    expect(cmd({ type: 'scene', seed: -1 })).toBeNull();
    expect(cmd({ type: 'scene', shift: 'weekend' })).toBeNull();
    expect(cmd({ type: 'scene', shift: 'clock', lighting: 'shift' })).not.toBeNull();
    expect(cmd({ type: 'scene', lighting: 'dim', seed: 7 })).not.toBeNull();
  });
});
