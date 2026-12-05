// The API the video system (VMS) sends its warnings to, over HTTP: see docs/VMS-API.md.
//   GET  /api/stations               what a warning can be about, and which camera sees it
//   POST /api/warnings               raise a warning
//   GET  /api/warnings?after=cursor  those that have changed since (default: all that are kept)
//   GET  /api/warnings/{id}
//   POST /api/warnings/{id}/cancel   withdraw one that nobody has accepted yet
//   GET  /api/line/state             the line, its stations and guard doors, as its PLC reports them
//   GET  /api/line/events?after=cursor  what of that has changed since (default: all that are kept)
//   GET  /api/cameras/{id}/mask.png  which parts of the camera's picture are not machine (white)
// Every request needs the key: `Authorization: Bearer <VMS_API_KEY>`. Without a key set on the server
// the API is off.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GUARD_DOORS, HMIS } from '../sim/guards';
import { MAX_CLOSED, type Warning, cancelWarning, places, raiseWarning } from '../sim/warnings';
import { CAMERAS } from '../view/cameras';
import type { LineHost } from './host';
import { type CameraMasks, doorsInView, mounting } from './masks';
import { parseWarning } from './validate';

const MAX_BODY = 16 << 10;

export interface ApiOptions {
  /** VMS_API_KEY. */
  key?: string;
  /** Tells the ids and cursors of this run from those of an earlier one. Default: a new one. */
  run?: string;
  log?: (msg: string) => void;
  /** Renders the camera masks; without it, asking for one gets 503. */
  masks?: CameraMasks;
  /** Whether the feeds have camera realism on (CAMERA_REALISM), which is part of the mounting. Default: on. */
  realism?: boolean;
}

/** A body that isn't JSON. */
class Binary {
  constructor(
    readonly type: string,
    readonly data: Buffer,
  ) {}
}

export interface WarningRecord {
  id: string;
  command: Warning['command'];
  station: string;
  message: string;
  ref: string | null;
  state: 'raised' | 'accepted' | 'closed';
  result: Warning['result'];
  /** The operator's answer. */
  note: string | null;
  door: string;
  hmi: string;
  raisedAt: string;
  acceptedAt: string | null;
  startedAt: string | null;
  closedAt: string | null;
  /** Once it is closed: seconds an operator has worked on it behind the open guard door. */
  workSeconds: number | null;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Seconds to wait before asking again (Retry-After). */
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest();

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new ApiError(413, `the body must be at most ${MAX_BODY} bytes`);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError(400, 'the body must be JSON in UTF-8');
  }
}

/** Handles requests under /api. */
export function createApi(host: LineHost, opts: ApiOptions = {}): (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> {
  const run = opts.run ?? `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
  const key = opts.key ? digest(opts.key) : null;
  const log = opts.log ?? (() => {});
  const realism = opts.realism ?? true;
  const plant = () => host.sim.state.plant;
  const time = (t: number | null) => (t === null ? null : new Date(host.sim.state.epochMs + t * 1000).toISOString());

  const record = (w: Warning): WarningRecord => {
    const closed = w.state === 'closed';
    return {
      id: `${run}-${w.id}`,
      command: w.command,
      station: w.station,
      message: w.message,
      ref: w.ref,
      state: w.state === 'done' ? 'accepted' : w.state,
      // The operator's answer is all the sender gets: until they have given it, nothing is known.
      result: closed ? w.result : null,
      note: closed ? w.note || null : null,
      door: GUARD_DOORS[w.door].id,
      hmi: HMIS[w.hmi].id,
      raisedAt: time(w.t)!,
      acceptedAt: time(w.acceptedAt),
      startedAt: time(w.startedAt),
      closedAt: time(w.closedAt),
      workSeconds: closed ? Math.round(w.worked * 10) / 10 : null,
    };
  };
  /** The change number a cursor of this run stands for, if all changes since it are kept (`dropped`..`rev`); else null. */
  const cursorAt = (cursor: string, dropped: number, rev: number): number | null => {
    const [, from, n] = /^([^.]+)\.(\d{1,15})$/.exec(cursor) ?? [];
    if (from !== run) return null;
    return Number(n) >= dropped && Number(n) <= rev ? Number(n) : null;
  };
  const find = (id: string): Warning => {
    const { list, closed } = plant().warnings;
    const w = [...list, ...closed].find((x) => `${run}-${x.id}` === id);
    if (!w) throw new ApiError(404, `no warning ${id.slice(0, 80)} (the line only keeps the last ${MAX_CLOSED} closed ones, and none from before it was restarted)`);
    return w;
  };

  async function answer(req: IncomingMessage, url: URL): Promise<[number, unknown]> {
    const { method } = req;
    const path = url.pathname.replace(/\/$/, '');
    const only = (allowed: string) => {
      if (method !== allowed) throw new ApiError(405, `use ${allowed}`);
    };
    if (path === '/api/stations') {
      only('GET');
      const cameras = new Map(CAMERAS.map((c) => [c.mount.station, c.id]));
      return [
        200,
        {
          line: host.sim.cfg.id,
          mounting: mounting(host.sim.state.scene.seed, realism),
          stations: places(host.sim.cfg).map((p) => ({ id: p.id, name: p.name, door: GUARD_DOORS[p.door].id, machine: GUARD_DOORS[p.door].name, camera: cameras.get(p.id) ?? null })),
          cameras: CAMERAS.map((c) => ({ id: c.id, title: c.title, station: c.mount.station, doors: doorsInView(host.sim.cfg, c), mask: `/api/cameras/${c.id}/mask.png` })),
        },
      ];
    }
    const [, maskOf] = /^\/api\/cameras\/([^/]+)\/mask\.png$/.exec(path) ?? [];
    if (maskOf !== undefined) {
      only('GET');
      if (!CAMERAS.some((c) => c.id === maskOf)) throw new ApiError(404, `no camera ${maskOf.slice(0, 80)}: see GET /api/stations`);
      if (!opts.masks) throw new ApiError(503, 'this server makes no camera masks');
      const png = opts.masks.peek(maskOf);
      if (!png) throw new ApiError(503, 'the mask is being made (from a minute of the line running): ask again in a minute', 60);
      return [200, new Binary('image/png', png)];
    }
    if (path === '/api/warnings') {
      if (method === 'POST') {
        const body = parseWarning(await readJson(req));
        if ('error' in body) throw new ApiError(400, body.error);
        if (!places(host.sim.cfg).some((p) => p.id === body.station)) throw new ApiError(422, `no station ${body.station}: see GET /api/stations`);
        const done = raiseWarning(plant(), host.sim.cfg, body);
        if (!done) throw new ApiError(429, 'too many open warnings: wait until some have been answered, or withdraw some');
        const r = record(done.warning);
        if (done.fresh) log(`warning ${r.id} from the VMS: ${r.command} ${r.station}${r.message ? ` (${r.message})` : ''}`);
        return [done.fresh ? 201 : 200, r];
      }
      only('GET');
      const { list, closed, rev, dropped } = plant().warnings;
      const after = url.searchParams.get('after') ?? '';
      // A cursor from before a restart, or so old that changes since aren't all kept, starts over.
      const at = cursorAt(after, dropped, rev);
      const valid = at !== null;
      const known = at ?? 0;
      return [200, { cursor: `${run}.${rev}`, reset: after !== '' && !valid, warnings: [...closed, ...list].filter((w) => w.rev > known).sort((a, b) => a.rev - b.rev).map(record) }];
    }
    if (path === '/api/line/state') {
      only('GET');
      // What a PLC reports over OPC UA, and nothing else: not why a station stands still.
      const { line, stations, doors, rev } = host.line;
      return [
        200,
        {
          line: host.sim.cfg.id,
          state: line.state,
          running: line.state === 'Execute',
          since: time(line.since),
          stations: stations.map((x) => ({ id: x.id, state: x.state, since: time(x.since), door: GUARD_DOORS[x.door].id })),
          doors: doors.map((d) => ({ id: d.id, open: d.open, since: time(d.since) })),
          cursor: `${run}.${rev}`,
        },
      ];
    }
    if (path === '/api/line/events') {
      only('GET');
      const { rev, dropped } = host.line;
      const after = url.searchParams.get('after') ?? '';
      // As for the warnings: a cursor from before a restart, or older than the changes kept, starts over.
      const at = cursorAt(after, dropped, rev);
      const valid = at !== null;
      const events = host.line.after(at ?? 0).map(({ n: _n, t, ...e }) => ({ ...e, at: time(t) }));
      return [200, { cursor: `${run}.${rev}`, reset: after !== '' && !valid, events }];
    }
    const [, id, action] = /^\/api\/warnings\/([^/]+)(?:\/(cancel))?$/.exec(path) ?? [];
    if (!id) throw new ApiError(404, 'not found');
    only(action ? 'POST' : 'GET');
    const w = find(id);
    if (action && !cancelWarning(plant(), w.id) && w.result !== 'cancelled') throw new ApiError(409, `an operator has already ${w.state === 'closed' ? 'answered' : 'accepted'} it`);
    return [200, record(w)];
  }

  return async (req, res, url) => {
    let status: number;
    let body: unknown;
    let retryAfter: number | undefined;
    try {
      if (!key) throw new ApiError(503, 'the API is off: set VMS_API_KEY on the server');
      const given = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
      if (!timingSafeEqual(digest(given), key)) throw new ApiError(401, 'send the key as "Authorization: Bearer <key>"');
      [status, body] = await answer(req, url);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      [status, body, retryAfter] = [err.status, { error: err.message }, err.retryAfter];
    }
    if (status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
    if (retryAfter !== undefined) res.setHeader('Retry-After', String(retryAfter));
    // (What is left of a body that wasn't read.)
    if (!req.complete) res.setHeader('Connection', 'close');
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (body instanceof Binary) {
      res.setHeader('Content-Type', body.type);
      res.end(body.data);
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };
}
