import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_CLOSED, acceptWarning } from '../sim/warnings';
import { type WarningRecord, createApi } from './api';
import { LineHost } from './host';
import type { CameraMasks } from './masks';
import { createHttpServer } from './http';

const KEY = 'test-key';
let host: LineHost;
let server: http.Server;
let base: string;

beforeAll(async () => {
  // Looked up on each request, so every test can have a line of its own.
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
beforeEach(() => (host = new LineHost({ seed: 3, incidents: false, oddities: false, maintenance: false })));

async function call<T = WarningRecord>(method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${KEY}` }): Promise<{ status: number; body: T & { error?: string } }> {
  const res = await fetch(base + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  expect(res.headers.get('content-type')).toContain('application/json');
  return { status: res.status, body: (await res.json()) as T & { error?: string } };
}
interface Changes {
  cursor: string;
  reset: boolean;
  warnings: WarningRecord[];
}

describe('the VMS API', () => {
  it('needs the key, and is off without one', async () => {
    expect((await call('GET', '/stations', undefined, {})).status).toBe(401);
    expect((await call('POST', '/warnings', { command: 'check', station: 'EM40' }, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect(host.sim.state.plant.warnings.list).toEqual([]);
    const off = createHttpServer({ api: createApi(host) });
    await new Promise<void>((resolve) => off.listen(0, '127.0.0.1', resolve));
    const res = await fetch(`http://127.0.0.1:${(off.address() as AddressInfo).port}/api/stations`, { headers: { authorization: 'Bearer ' } });
    expect(res.status).toBe(503);
    off.close();
  });

  it('lists the stations, and the station each camera watches', async () => {
    const { body } = await call<{ stations: { id: string; camera: string | null }[]; cameras: { id: string; station: string }[] }>('GET', '/stations');
    expect(body.stations.find((x) => x.id === 'EM40')).toMatchObject({ door: 'DOOR5', camera: 'housing' });
    expect(body.stations.find((x) => x.id === 'EM31')).toMatchObject({ door: 'DOOR5', camera: null });
    for (const c of body.cameras) expect(body.stations.some((x) => x.id === c.station && x.camera === c.id)).toBe(true);
  });

  it('gives the cameras’ mounting, the doors each sees and their masks', async () => {
    const { body } = await call<{ mounting: string; cameras: { id: string; doors: string[]; mask: string }[] }>('GET', '/stations');
    expect(body.mounting).toMatch(new RegExp(`^${host.sim.state.scene.seed}-r[0-9a-f]{8}$`));
    expect(body.cameras.find((c) => c.id === 'housing')).toMatchObject({ doors: expect.arrayContaining(['DOOR5']), mask: '/api/cameras/housing/mask.png' });
    // Without a renderer there are no masks; with one, the PNG comes as it is.
    expect((await call('GET', '/cameras/housing/mask.png')).status).toBe(503);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const asked: string[] = [];
    let ready = false;
    const masks = { peek: (id: string) => (asked.push(id), ready ? png : null) } as unknown as CameraMasks;
    const withMasks = createHttpServer({ api: createApi(host, { key: KEY, masks }) });
    await new Promise<void>((resolve) => withMasks.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(withMasks.address() as AddressInfo).port}/api/cameras`;
    const auth = { authorization: `Bearer ${KEY}` };
    const making = await fetch(`${url}/housing/mask.png`, { headers: auth });
    expect(making.status).toBe(503);
    expect(making.headers.get('retry-after')).toBe('60');
    ready = true;
    const res = await fetch(`${url}/housing/mask.png`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await res.arrayBuffer())).toEqual(png);
    expect((await fetch(`${url}/nosuch/mask.png`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${url}/housing/mask.png`)).status).toBe(401);
    expect(asked).toEqual(['housing', 'housing']);
    withMasks.close();
  });

  it('follows a warning from raised to the operator’s answer', async () => {
    const first = await call('POST', '/warnings', { command: 'check', station: 'EM40', message: 'Hose hanging low', ref: 'vms-17' });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ id: 'run1-1', command: 'check', station: 'EM40', message: 'Hose hanging low', ref: 'vms-17', state: 'raised', result: null, note: null, door: 'DOOR5', hmi: 'HMI1', acceptedAt: null, closedAt: null, workSeconds: null });
    // The same again is the same warning.
    const again = await call('POST', '/warnings', { command: 'check', station: 'EM40', message: 'Still there', ref: 'vms-18' });
    expect(again).toMatchObject({ status: 200, body: { id: 'run1-1', ref: 'vms-17' } });
    let { cursor } = (await call<Changes>('GET', '/warnings')).body;
    const changes = async () => {
      const { body } = await call<Changes>('GET', `/warnings?after=${cursor}`);
      cursor = body.cursor;
      return body.warnings;
    };
    expect(await changes()).toEqual([]);
    const { sim } = host;
    acceptWarning(sim.state.plant, sim.cfg, sim.state.plant.warnings.list[0]);
    expect(await changes()).toMatchObject([{ id: 'run1-1', state: 'accepted', result: null }]);
    expect((await call('POST', '/warnings/run1-1/cancel')).status).toBe(409);
    const seen: WarningRecord[] = [];
    for (let t = 0; t < 300 && seen.at(-1)?.state !== 'closed'; t++) {
      sim.advance(1);
      seen.push(...(await changes()));
    }
    // Nothing of the result before they have answered.
    expect(seen.map((w) => [w.state, w.result])).toEqual([['accepted', null], ['closed', 'nothingFound']]);
    expect(seen[0].startedAt).not.toBeNull();
    expect(seen[1]).toMatchObject({ note: 'Nothing wrong' });
    expect(seen[1].workSeconds).toBeGreaterThan(20);
    const times = [seen[1].raisedAt, seen[1].acceptedAt!, seen[1].startedAt!, seen[1].closedAt!];
    expect([...times].sort()).toEqual(times);
  });

  it('withdraws a warning that nobody has accepted, and that again', async () => {
    await call('POST', '/warnings', { command: 'clean', station: 'EM14B' });
    expect(await call('POST', '/warnings/run1-1/cancel')).toMatchObject({ status: 200, body: { state: 'closed', result: 'cancelled' } });
    expect((await call('POST', '/warnings/run1-1/cancel')).status).toBe(200);
  });

  it('the same request again never raises a second warning, also after the first is closed', async () => {
    const body = { command: 'check', station: 'EM40', ref: 'a1' };
    await call('POST', '/warnings', body);
    await call('POST', '/warnings/run1-1/cancel');
    expect(await call('POST', '/warnings', body)).toMatchObject({ status: 200, body: { id: 'run1-1', state: 'closed' } });
    expect(await call('POST', '/warnings', { ...body, ref: 'a2' })).toMatchObject({ status: 201, body: { id: 'run1-2' } });
  });

  it('keeps the last closed ones by when they were closed, and says when a cursor is too old to catch up', async () => {
    await call('POST', '/warnings', { command: 'check', station: 'EM11' });
    const { cursor } = (await call<Changes>('GET', '/warnings')).body;
    const many = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const { id } = (await call('POST', '/warnings', { command: 'check', station: 'EM40' })).body;
        await call('POST', `/warnings/${id}/cancel`);
      }
    };
    await many(MAX_CLOSED);
    await call('POST', '/warnings/run1-1/cancel');
    expect((await call('GET', '/warnings/run1-1')).body).toMatchObject({ state: 'closed', result: 'cancelled' });
    const late = (await call<Changes>('GET', `/warnings?after=${cursor}`)).body;
    expect(late.reset).toBe(true);
    expect(late.warnings).toHaveLength(MAX_CLOSED);
    expect(late.warnings.at(-1)!.id).toBe('run1-1');
    expect((await call<Changes>('GET', `/warnings?after=${late.cursor}`)).body).toMatchObject({ reset: false, warnings: [] });
  }, 30_000);

  it('a cursor from before a restart starts over and says so', async () => {
    await call('POST', '/warnings', { command: 'check', station: 'EM40' });
    expect((await call<Changes>('GET', '/warnings?after=old.7')).body).toMatchObject({ reset: true, cursor: 'run1.1', warnings: [{ id: 'run1-1' }] });
    expect((await call('GET', '/warnings/old-1')).status).toBe(404);
    // Only a whole cursor of this run counts.
    for (const bad of ['run1.1.x', 'run1.1x', 'xrun1.1', 'run1.', 'run1']) expect((await call<Changes>('GET', `/warnings?after=${bad}`)).body.reset, bad).toBe(true);
    expect((await call<Changes>('GET', '/warnings?after=run1.1')).body).toMatchObject({ reset: false, warnings: [] });
  });

  it('says what is wrong with a request', async () => {
    const bytes = Buffer.concat([Buffer.from('{"command":"check","station":"EM40","message":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect((await fetch(`${base}/warnings`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: bytes })).status).toBe(400);
    for (const [status, body] of [
      [400, 'not json'],
      [400, '[]'],
      [400, { command: 'stop', station: 'EM40' }],
      [400, { command: 'check' }],
      [400, { command: 'check', station: 'EM40', message: 'x'.repeat(121) }],
      [422, { command: 'check', station: 'EM99' }],
      [413, 'x'.repeat(20_000)],
    ] as const) {
      const r = await call('POST', '/warnings', body);
      expect(r.status).toBe(status);
      expect(r.body.error).toBeTruthy();
    }
    expect((await call('DELETE', '/warnings/run1-1')).status).toBe(405);
    expect((await call('GET', '/nothing')).status).toBe(404);
    const { stations } = (await call<{ stations: { id: string }[] }>('GET', '/stations')).body;
    const statuses = new Set<number>();
    for (const { id } of stations) for (const command of ['check', 'clean']) statuses.add((await call('POST', '/warnings', { command, station: id })).status);
    expect([...statuses]).toEqual([201, 429]);
  });
});
