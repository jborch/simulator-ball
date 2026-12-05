// Simulation host: owns the one simulation of the line, runs it in real time and streams it to
// every connected viewer. The CATCH.AI reporter runs here too, so it uses the API key directly.
// Transport-agnostic: viewers are plain callbacks (see ws.ts for the WebSocket side).
import { CatchAiApi } from '../catchai/api';
import { Reporter, type ReporterStatus } from '../catchai/reporter';
import { catalogue } from '../catchai/catalogue';
import type { CameraObject, Command, ToClient } from '../sim/protocol';
import { doorStates } from '../sim/plc';
import { Simulation } from '../sim/simulation';
import { type IncidentChange, type IncidentKind, INCIDENT_TEXT } from '../sim/incidents';
import { ODDITY_TEXT, type OddityKind } from '../sim/oddities';
import { GUARD_DOORS } from '../sim/guards';
import type { SceneState, Shift, SimEvent } from '../sim/types';
import { LineStateTracker } from './linestate';

export interface HostOptions {
  seed?: number;
  /**
   * Scene seed, shift and lighting (SCENE_SEED, SCENE_SHIFT, SCENE_LIGHTING). Default: a new seed
   * every run, the shift by the server's clock, and lighting that follows the shift.
   */
  scene?: { seed?: number; shift?: SceneState['shiftMode']; lighting?: SceneState['lightingMode'] };
  /** Visible incidents also happen by themselves (INCIDENTS). Default: yes. */
  incidents?: boolean;
  /** How many times as often as the config says they do (INCIDENT_RATE, > 0). Default: 1. */
  incidentRate?: number;
  /** The shifts that rate holds in (INCIDENT_RATE_SHIFTS). Default: all. */
  incidentRateShifts?: readonly Shift[];
  /** They and the oddities keep apart, one at a time in view of each camera (INCIDENTS_APART). Default: no. */
  incidentsApart?: boolean;
  /** So do harmless oddities (ODDITIES), and the operators clean and service the machines when it is due (MAINTENANCE). Default: yes. */
  oddities?: boolean;
  maintenance?: boolean;
  /** Called when a visible incident starts, develops, stops the line or ends, and when a harmless oddity comes or goes: the ground truth for vision tests. */
  onIncident?: (record: IncidentRecord | OddityRecord) => void;
  /** `noAuth`: the CATCH.AI server has authentication off, so no API key is needed. */
  /** `timeOffsetHours`: report every time this many hours earlier (CATCHAI_TIME_OFFSET_HOURS). */
  catchai?: { url: string; apiKey?: string; noAuth?: boolean; enabled: boolean; timeOffsetHours?: number };
  /** Simulation steps run about this often. */
  stepMs?: number;
  /** Frames (and the events since the last frame) go out this often. */
  frameMs?: number;
  log?: (msg: string) => void;
}

export interface Viewer {
  /**
   * `json` is one serialized ToClient message (serialized once for all viewers). Frames are
   * `droppable`: each one replaces the last, so a slow viewer may skip some.
   */
  send(json: string, droppable: boolean): void;
}

const encode = (msg: ToClient) => JSON.stringify(msg);

export interface IncidentRecord {
  event: IncidentChange['event'];
  /** Wall-clock time (ISO 8601), to match against camera recordings. */
  time: string;
  id: number;
  kind: IncidentKind;
  station: string;
  moverId?: number;
  /** The robot or feeder it is on, or 'label', 'destacker' or 'belt'. */
  target?: string;
  /** Where it is on the belt now (loop position, m), for what goes round with it. */
  position?: number;
  /** Gradual ones: how far it has developed, 0..1. */
  severity?: number;
  /** Seconds since it started. */
  after?: number;
  /** stop: what it has stopped (a robot, feeder or alarm, or `jam-<mover>`). */
  stop?: string;
  /** end: `fixed` before it stopped anything, `repaired` after it had, or `gone` with its pen. */
  how?: IncidentChange['how'];
}

/** Something that looks odd but leads to nothing: whoever flags it raises a false alarm. */
export interface OddityRecord {
  harmless: true;
  event: 'start' | 'end';
  time: string;
  /** Counted apart from the incidents. */
  id: number;
  kind: OddityKind;
  station: string;
  /** The guard door it is behind or on. */
  door: string;
  after?: number;
  /** end: `tidied` by an operator, or `gone` (the last of an odd batch has left the line). */
  how?: 'tidied' | 'gone';
}

/** If the host stalls longer than this, skip ahead instead of replaying the gap. */
const MAX_CATCH_UP_S = 5;
/** Recent events sent to a viewer when it connects, so its log isn't empty. */
const RECENT_EVENTS = 200;

export class LineHost {
  readonly sim: Simulation;
  /** What the PLC would report of the line, its stations and guard doors, followed after every scan (for the VMS API). */
  readonly line: LineStateTracker;
  private readonly viewers = new Set<Viewer>();
  private readonly opts: Required<Pick<HostOptions, 'stepMs' | 'frameMs'>>;
  private readonly log: (msg: string) => void;
  private reporter: Reporter | null = null;
  /** Reporting was turned on, but the server has no API key: shown as an error, nothing is sent. */
  private missingKey: number | null = null;
  private pending: SimEvent[] = [];
  private recent: SimEvent[] = [];
  private timers: ReturnType<typeof setInterval>[] = [];
  private last = 0;
  private lastFrame = 0;
  private loggedProblem: string | null = null;
  /** The shift last logged. */
  private shift: SceneState['shift'] | null = null;

  constructor(private readonly options: HostOptions = {}) {
    const sceneSeed = options.scene?.seed ?? Math.floor(Math.random() * 0xffffffff);
    this.sim = new Simulation({
      seed: options.seed ?? Date.now() & 0x7fffffff,
      epochMs: Date.now(),
      sceneSeed,
      shift: options.scene?.shift,
      lighting: options.scene?.lighting ?? 'shift',
      localOffsetMs: -new Date().getTimezoneOffset() * 60_000,
      incidents: options.incidents,
      incidentRate: options.incidentRate,
      incidentRateShifts: options.incidentRateShifts,
      incidentsApart: options.incidentsApart,
      oddities: options.oddities,
      maintenance: options.maintenance,
    });
    this.opts = { stepMs: options.stepMs ?? 5, frameMs: options.frameMs ?? 1000 / 30 };
    this.log = options.log ?? (() => {});
    this.logScene();
    this.line = new LineStateTracker(this.sim.cfg, this.sim.state);
    this.sim.watch(() => this.line.observe(this.sim.state));
    this.sim.command({ type: 'start' }, 'system');
    if (options.catchai?.enabled) this.setReporting(true);
  }

  start(): void {
    if (this.timers.length) return;
    this.last = performance.now();
    this.timers.push(
      setInterval(() => this.step(performance.now()), this.opts.stepMs),
      setInterval(() => {
        this.syncClock();
        void this.reporter?.tick();
        const status = this.reportingStatus();
        this.logProblem(status);
        this.broadcast({ type: 'catchai', status });
      }, 1000),
    );
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.reporter?.stop();
  }

  /**
   * Keeps the hall's clock on local time: the sim falls behind when the host stalls or the computer
   * sleeps, and summer time starts and ends. Small differences are left, so the clock never goes back
   * over a change of shift. Public for tests.
   */
  syncClock(now = new Date()): void {
    const { epochMs, plant, scene } = this.sim.state;
    const offset = now.getTime() - now.getTimezoneOffset() * 60_000 - (epochMs + plant.t * 1000);
    if (Math.abs(offset - scene.localOffsetMs) > 2000) scene.localOffsetMs = offset;
  }

  /** Advances to `now` (ms, performance clock) and streams what happened. Public for tests. */
  step(now: number): void {
    this.sim.advance(Math.min((now - this.last) / 1000, MAX_CATCH_UP_S));
    this.last = now;
    this.trackIncidents();
    if (this.sim.state.scene.shift !== this.shift) this.logScene();
    const events = this.sim.drainEvents();
    if (events.length > 0) {
      this.reporter?.push(events);
      this.pending.push(...events);
      // A late viewer gets the recent log, not every snap curve (each is hundreds of samples).
      this.recent.push(...events.filter((e) => e.kind !== 'series'));
      if (this.recent.length > RECENT_EVENTS * 2) this.recent = this.recent.slice(-RECENT_EVENTS);
    }
    if (now - this.lastFrame >= this.opts.frameMs) {
      this.lastFrame = now;
      if (this.pending.length > 0) {
        this.broadcast({ type: 'events', events: this.pending });
        this.pending = [];
      }
      this.broadcast({ type: 'frame', frame: this.sim.frame() });
    }
  }

  /** Adds a viewer and brings it up to date. Returns a function that removes it. */
  connect(viewer: Viewer): () => void {
    this.viewers.add(viewer);
    viewer.send(encode({ type: 'frame', frame: this.sim.frame() }), false);
    const recent = this.recent.slice(-RECENT_EVENTS);
    if (recent.length > 0) viewer.send(encode({ type: 'events', events: recent }), false);
    viewer.send(encode({ type: 'catchai', status: this.reportingStatus() }), false);
    return () => this.viewers.delete(viewer);
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  command(command: Command, origin: string): void {
    const accepted = this.sim.command(command, origin);
    if (command.type === 'scene' && accepted) this.logScene(origin);
    if (command.type === 'incident' || command.type === 'oddity') {
      if (accepted) this.trackIncidents();
      else this.log(`${command.type} ${command.kind}${command.station ? ` near ${command.station}` : ''} from ${origin}: nothing suitable there now`);
    }
  }

  /** Logs the surroundings, which change what the cameras see: at the start, on a command, and at each change of shift. */
  private logScene(origin?: string): void {
    const sc = this.sim.state.scene;
    this.shift = sc.shift;
    const lighting = sc.lightingMode === 'shift' ? 'lighting by shift' : `${sc.lightingMode} lighting`;
    const shift = sc.shiftMode === 'clock' ? `${sc.shift} shift (by the clock)` : `${sc.shiftMode} shift`;
    this.log(`scene: seed ${sc.seed}, ${shift}, ${lighting}${origin ? ` (from ${origin})` : ''}`);
  }

  /** Logs what has happened to the visible incidents and oddities since the last call. */
  private trackIncidents(): void {
    for (const { event, t, oddity: x, how } of this.sim.drainOddities()) {
      const after = Math.round((t - x.t) * 10) / 10;
      const door = GUARD_DOORS[x.door].id;
      this.log(`oddity #${x.id} ${event} (harmless): ${ODDITY_TEXT[x.kind]} near ${x.station}${how ? `, ${how} after ${after} s` : ''}`);
      this.options.onIncident?.({
        harmless: true,
        event,
        time: new Date(this.sim.state.epochMs + t * 1000).toISOString(),
        id: x.id,
        kind: x.kind,
        station: x.station,
        door,
        ...(event === 'end' ? { after } : {}),
        ...(how ? { how } : {}),
      });
    }
    for (const { event, t, incident: x, how, position } of this.sim.drainIncidents()) {
      const after = Math.round((t - x.t) * 10) / 10;
      const mover = x.moverId !== undefined && x.kind !== 'jam' ? ` (mover ${x.moverId})` : '';
      const what = `incident #${x.id} ${event}: ${INCIDENT_TEXT[x.kind]} near ${x.station}${x.target ? ` (${x.target})` : mover}`;
      this.log(`${what}${event === 'develop' ? `, ${Math.round(x.k * 100)} %` : event === 'stop' ? `, has stopped ${x.stop} after ${after} s` : event === 'end' ? `, ${how} after ${after} s` : ''}`);
      this.options.onIncident?.({
        event,
        time: new Date(this.sim.state.epochMs + t * 1000).toISOString(),
        id: x.id,
        kind: x.kind,
        station: x.station,
        ...(x.moverId !== undefined ? { moverId: x.moverId } : {}),
        ...(x.target !== undefined ? { target: x.target } : {}),
        ...(position !== null ? { position: Math.round(position * 1000) / 1000 } : {}),
        ...(x.growth > 0 ? { severity: Math.round(x.k * 100) / 100 } : {}),
        ...(event !== 'start' ? { after } : {}),
        ...(x.stop !== undefined ? { stop: x.stop } : {}),
        ...(how ? { how } : {}),
      });
    }
  }

  snapshot(viewer: Viewer): void {
    viewer.send(encode({ type: 'snapshot', state: this.sim.state }), false);
  }

  /** Turns CATCH.AI reporting on or off for the line (affects every viewer). */
  setReporting(enabled: boolean): void {
    const cfg = this.options.catchai;
    if (!cfg || enabled === (this.reporter !== null || this.missingKey !== null)) return;
    this.reporter?.stop();
    this.reporter = null;
    this.missingKey = null;
    if (enabled && !cfg.apiKey && !cfg.noAuth) {
      this.missingKey = Date.now();
    } else if (enabled) {
      const batch = this.sim.state.plc.batch;
      this.reporter = new Reporter(new CatchAiApi(cfg.url, cfg.apiKey), this.sim.cfg, batch && batch.state !== 'complete' ? batch : null, {
        timeOffsetMs: (cfg.timeOffsetHours ?? 0) * 3600_000,
      });
      // So every door has a state from the start, not only once it is first opened.
      this.reporter.push(doorStates(this.sim.state, this.sim.cfg));
      void this.reporter.tick();
    }
    this.log(`CATCH.AI reporting ${enabled ? `on (${cfg.url})` : 'off'}`);
    this.broadcast({ type: 'catchai', status: this.reportingStatus() });
  }

  reportingStatus(): ReporterStatus | null {
    if (this.missingKey !== null && this.options.catchai) {
      return {
        state: 'error',
        url: this.options.catchai.url,
        line: catalogue(this.sim.cfg).line,
        queued: 0,
        sent: { items: 0, merges: 0, data: 0 },
        rejected: 0,
        dropped: 0,
        lastError: 'CATCHAI_API_KEY is not set on the server',
        problem: { kind: 'config', status: 0, detail: 'CATCHAI_API_KEY is not set on the server', since: this.missingKey, retryInMs: null },
        scopedIdBase: null,
      };
    }
    return this.reporter?.status() ?? null;
  }

  /** Logs when reporting starts failing, changes reason, or recovers (not every retry). */
  private logProblem(status: ReporterStatus | null): void {
    const p = status?.problem ?? null;
    const key = p ? `${p.kind}:${p.status}` : null;
    if (key === this.loggedProblem) return;
    if (p) this.log(`CATCH.AI problem (${p.kind}): ${p.detail}`);
    else if (this.loggedProblem && status) this.log('CATCH.AI reachable again');
    this.loggedProblem = key;
  }

  /** Passes a camera feed's object boxes on to the viewers (dropped for slow viewers, like frames). */
  relayObjects(camera: string, time: string, objects: CameraObject[]): void {
    if (this.viewers.size === 0) return;
    const json = encode({ type: 'objects', camera, time, objects });
    for (const v of this.viewers) v.send(json, true);
  }

  private broadcast(msg: ToClient): void {
    if (this.viewers.size === 0) return;
    const json = encode(msg);
    for (const v of this.viewers) v.send(json, msg.type === 'frame');
  }
}
