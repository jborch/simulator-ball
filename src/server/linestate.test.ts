import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GUARD_DOORS, zones } from '../sim/guards';
import { Simulation } from '../sim/simulation';
import { sendTo, steadyConfig } from '../sim/testing';
import { createApi } from './api';
import { LineHost } from './host';
import { createHttpServer } from './http';
import { LineStateTracker } from './linestate';

const KEY = 'test-key';
let host: LineHost;
let server: http.Server;
let base: string;

beforeAll(async () => {
  let api: { host: LineHost; handle: ReturnType<typeof createApi> } | null = null;
  server = createHttpServer({
    api: (req, res, url) => {
      if (api?.host !== host) api = { host, handle: createApi(host, { key: KEY, run: 'run1' }) };
      return api.handle(req, res, url);
    },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
afterAll(() => void server.close());
// The shift by the clock would make each run a little different.
beforeEach(() => (host = new LineHost({ seed: 3, scene: { seed: 1, shift: 'day' }, incidents: false, oddities: false, maintenance: false })));

interface State {
  line: string;
  state: string;
  running: boolean;
  since: string;
  stations: { id: string; state: string; since: string; door: string }[];
  doors: { id: string; open: boolean; since: string | null }[];
  cursor: string;
}
interface Event {
  kind: 'line' | 'station' | 'door';
  id: string;
  state?: string;
  open?: boolean;
  at: string;
}
interface Events {
  cursor: string;
  reset: boolean;
  events: Event[];
}

async function get<T>(path: string, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }): Promise<{ status: number; body: T & { error?: string } }> {
  const res = await fetch(base + path, { headers });
  expect(res.headers.get('content-type')).toContain('application/json');
  return { status: res.status, body: (await res.json()) as T & { error?: string } };
}
const time = (t: number) => new Date(host.sim.state.epochMs + t * 1000).toISOString();

describe('the line state API', () => {
  it('needs the key', async () => {
    expect((await get('/line/state', {})).status).toBe(401);
    expect((await get('/line/events', { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await fetch(`${base}/line/state`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` } })).status).toBe(405);
  });

  it('gives the line, every station and every guard door, as the PLC has them', async () => {
    host.sim.advance(20);
    const { status, body } = await get<State>('/line/state');
    expect(status).toBe(200);
    const { plc } = host.sim.state;
    expect(body).toMatchObject({ line: 'L07', state: 'Execute', running: true, since: time(plc.stateSince), cursor: `run1.${host.line.rev}` });
    expect(body.stations.map((x) => x.id)).toEqual(plc.stations.map((x) => x.id));
    expect(body.stations.find((x) => x.id === 'EM40')).toMatchObject({ state: 'running', door: 'DOOR5' });
    // The same doors as /api/stations.
    const { stations } = (await get<{ stations: { id: string; door: string }[] }>('/stations')).body;
    for (const x of body.stations) expect(x.door).toBe(stations.find((s) => s.id === x.id)!.door);
    expect(body.doors).toEqual(GUARD_DOORS.map((d) => ({ id: d.id, open: false, since: null })));
    // Nothing else: what is wrong, and why, is not the PLC's to say.
    expect(Object.keys(body).sort()).toEqual(['cursor', 'doors', 'line', 'running', 'since', 'state', 'stations']);
    for (const x of body.stations) expect(Object.keys(x).sort()).toEqual(['door', 'id', 'since', 'state']);
  });

  it('reports a guard door opened and shut, and the station behind it, when it happened', async () => {
    const { sim } = host;
    sim.advance(20);
    let { cursor } = (await get<Events>('/line/events')).body;
    // When the PLC saw DOOR5 open and shut, scan by scan.
    const door = GUARD_DOORS.findIndex((d) => d.id === 'DOOR5');
    const seen: { open: boolean; t: number }[] = [];
    sim.watch(() => {
      const open = sim.state.plc.doors[door] !== null;
      if (open !== (seen.at(-1)?.open ?? false)) seen.push({ open, t: sim.state.plant.t });
    });
    const warning = sendTo(sim, 'EM40');
    let state: State | null = null;
    for (let t = 0; t < 300 && warning.state !== 'closed'; t++) {
      sim.advance(1);
      if (!state && sim.state.plc.doors[door] !== null) state = (await get<State>('/line/state')).body;
    }
    expect(seen.map((x) => x.open)).toEqual([true, false]);
    expect(state!.doors[door]).toEqual({ id: 'DOOR5', open: true, since: time(seen[0].t) });
    expect(state!.stations.find((x) => x.id === 'EM40')).toMatchObject({ state: 'doorOpen' });
    sim.advance(5);
    const { body } = await get<Events>(`/line/events?after=${cursor}`);
    expect(body.reset).toBe(false);
    cursor = body.cursor;
    const doors = body.events.filter((e) => e.kind === 'door');
    expect(doors).toEqual([
      { kind: 'door', id: 'DOOR5', open: true, at: time(seen[0].t) },
      { kind: 'door', id: 'DOOR5', open: false, at: time(seen[1].t) },
    ]);
    const em40 = body.events.filter((e) => e.id === 'EM40');
    expect(em40[0]).toEqual({ kind: 'station', id: 'EM40', state: 'doorOpen', at: time(seen[0].t) });
    expect(em40.at(-1)!.state).toBe('running');
    expect((await get<State>('/line/state')).body.doors[door]).toEqual({ id: 'DOOR5', open: false, since: time(seen[1].t) });
    expect((await get<Events>(`/line/events?after=${cursor}`)).body).toEqual({ cursor, reset: false, events: [] });
  }, 30_000);

  it('reports the line stopping and starting, and a few changes a minute while it runs', async () => {
    const { sim } = host;
    sim.advance(30);
    const { cursor } = (await get<Events>('/line/events')).body;
    sim.advance(120);
    const running = (await get<Events>(`/line/events?after=${cursor}`)).body;
    expect(running.events.length).toBeLessThan(10);
    sim.command({ type: 'hold' });
    sim.advance(20);
    const held = (await get<Events>(`/line/events?after=${running.cursor}`)).body;
    expect(held.events.filter((e) => e.kind === 'line').map((e) => e.state)).toEqual(['Holding', 'Held']);
    expect(new Set(held.events.filter((e) => e.kind === 'station').map((e) => e.state))).toEqual(new Set(['stopped']));
    expect((await get<State>('/line/state')).body).toMatchObject({ state: 'Held', running: false, since: time(sim.state.plc.stateSince) });
    // An E-stop freezes everything mid-cycle: stopped too, whatever the station was doing.
    sim.command({ type: 'unhold' });
    sim.advance(10);
    sim.command({ type: 'abort' });
    sim.advance(1);
    const { body } = await get<State>('/line/state');
    expect(body).toMatchObject({ state: 'Aborted', running: false });
    expect(new Set(body.stations.map((x) => x.state))).toEqual(new Set(['stopped']));
  }, 30_000);

  it('starts over after a restart, or when the cursor is older than the changes kept, and says so', async () => {
    host.sim.advance(10);
    const all = (await get<Events>('/line/events')).body;
    expect(all.reset).toBe(false);
    expect(all.events.filter((e) => e.kind === 'line').map((e) => e.state)).toEqual(['Starting', 'Execute']);
    expect((await get<Events>('/line/events?after=old.3')).body).toEqual({ ...all, reset: true });
    expect((await get<Events>(`/line/events?after=run1.${host.line.rev + 1}`)).body.reset).toBe(true);
    expect((await get<Events>('/line/events?after=run1.x')).body.reset).toBe(true);
    // Many changes: the line held and resumed over and over.
    const { cursor } = all;
    const { state } = host.sim;
    for (let i = 0; i < 2100; i++) {
      state.plant.t += 0.01;
      state.plc.machine = i % 2 ? 'Execute' : 'Held';
      state.plc.stateSince = state.plant.t;
      host.line.observe(state);
    }
    const late = (await get<Events>(`/line/events?after=${cursor}`)).body;
    expect(late.reset).toBe(true);
    expect(late.events).toHaveLength(2000);
    expect(late.events.at(-1)).toEqual({ kind: 'line', id: 'L07', state: 'Execute', at: time(state.plant.t) });
    expect((await get<Events>(`/line/events?after=${late.cursor}`)).body).toEqual({ cursor: late.cursor, reset: false, events: [] });
  });
});

describe('following the stations', () => {
  const setup = () => {
    const sim = new Simulation({ seed: 1, cfg: steadyConfig() });
    const tracker = new LineStateTracker(sim.cfg, sim.state);
    const i = sim.cfg.stations.findIndex((d) => d.id === 'EM40');
    const at = (t: number, status: (typeof sim.state.plc.stations)[number]['status']) => {
      sim.state.plant.t = t;
      sim.state.plc.stations[i].status = status;
      tracker.observe(sim.state);
    };
    const changes = () => tracker.after(0).filter((e) => e.kind === 'station').map((e) => [e.t, e.kind === 'station' && e.state]);
    return { sim, tracker, i, at, changes };
  };

  it('counts waiting only once it has lasted 2 s, from when it began, whatever came before; anything else at once', () => {
    const { sim, tracker, i, at, changes } = setup();
    at(1, 'working');
    at(2, 'reading');
    at(3, 'passing');
    at(4, 'waiting');
    expect(changes()).toEqual([[1, 'running']]);
    // Starved for 1.9 s: still running.
    at(5, 'starved');
    at(6.9, 'blocked');
    at(7, 'working');
    expect(changes()).toEqual([[1, 'running']]);
    at(8, 'starved');
    at(9.9, 'starved');
    expect(tracker.stations[i]).toMatchObject({ state: 'running', since: 1 });
    at(10.1, 'blocked');
    expect(changes()).toEqual([[1, 'running'], [8, 'waiting']]);
    expect(tracker.stations[i]).toMatchObject({ state: 'waiting', since: 8 });
    at(10.2, 'working');
    at(10.3, 'fault');
    at(10.4, 'blocked');
    at(10.5, 'stopped');
    // A wait counts only after 2 s, also after a fault: a moment's wait on the way to a stop never shows.
    expect(changes().slice(2)).toEqual([[10.2, 'running'], [10.3, 'fault'], [10.5, 'stopped']]);
    // The guard is open the moment it moves, and an E-stop stops a station that was in mid-cycle.
    at(11, 'working');
    sim.state.plc.doors[zones(sim.cfg).stations[i].door] = 11.5;
    at(11.5, 'working');
    sim.state.plc.doors[zones(sim.cfg).stations[i].door] = null;
    sim.state.plant.estop = true;
    at(12, 'working');
    expect(changes().slice(5)).toEqual([[11, 'running'], [11.5, 'doorOpen'], [12, 'stopped']]);
    // A door opened and shut during the E-stop: the PLC leaves the station's status as it was then, the door tells.
    sim.state.plc.doors[zones(sim.cfg).stations[i].door] = 13;
    at(13, 'doorOpen');
    sim.state.plc.doors[zones(sim.cfg).stations[i].door] = null;
    at(14, 'doorOpen');
    expect(changes().slice(8)).toEqual([[13, 'doorOpen'], [14, 'stopped']]);
  });
});
