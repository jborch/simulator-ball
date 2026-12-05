// What the line's PLC would give a video system (VMS) over OPC UA: the line's PackML state, the state
// of each station and each guard door, since when, and a feed of the changes (served by api.ts, see
// docs/VMS-API.md). Only what a PLC knows: nothing of incidents, oddities, causes or the simulation.
// Follows the PLC after every scan, so the times are right however seldom the VMS asks.
import type { LineConfig } from '../sim/config';
import { GUARD_DOORS, zones } from '../sim/guards';
import type { MachineState, SimState, StationStatus } from '../sim/types';

/** What a VMS needs to know of a station: whether to judge what it sees there. */
export type StationState = 'running' | 'waiting' | 'stopped' | 'fault' | 'doorOpen';

const STATES: Record<StationStatus, StationState> = {
  working: 'running',
  reading: 'running',
  passing: 'running',
  // (For a mover: that is part of every cycle.)
  waiting: 'running',
  starved: 'waiting',
  blocked: 'waiting',
  stopped: 'stopped',
  fault: 'fault',
  doorOpen: 'doorOpen',
};

/** A station goes from running to waiting many times a minute in ordinary running: it only counts once it has waited this long (s). */
export const WAIT_REPORTED = 2;
/** Changes kept for the feed. */
export const MAX_LINE_EVENTS = 2000;

/** A change, and the sim time it happened. */
export type LineChange = { t: number } & (
  | { kind: 'line'; id: string; state: MachineState }
  | { kind: 'station'; id: string; state: StationState }
  | { kind: 'door'; id: string; open: boolean }
);
/** `n` counts them from the start. */
export type LineEvent = LineChange & { n: number };

export interface TrackedStation {
  id: string;
  /** Index into GUARD_DOORS. */
  door: number;
  state: StationState;
  /** Sim time it began. */
  since: number;
  /** Waiting that hasn't lasted long enough to count yet: since when. */
  waiting: number | null;
}

export interface TrackedDoor {
  id: string;
  open: boolean;
  /** Sim time it was last opened or shut; null if it hasn't moved since the start. */
  since: number | null;
}

export interface LineTrackerOptions {
  /** Default WAIT_REPORTED. */
  wait?: number;
  /** Default MAX_LINE_EVENTS. */
  keep?: number;
}

/**
 * A station's state as the PLC has it, with the guard door also while the PLC doesn't scan the stations
 * (E-stop), as frame.ts shows it. The door as the PLC's interlock switch last read it, so that a station
 * and its door change in the same scan.
 */
export function stationState(s: SimState, cfg: LineConfig, i: number): StationState {
  const { robots } = s.plant.stations[i];
  const faulted = robots.some((r) => r.fault > 0);
  if (robots.length && !faulted && s.plc.doors[zones(cfg).stations[i].door] !== null) return 'doorOpen';
  const state = STATES[s.plc.stations[i].status];
  // The door is shut by now, but the PLC hasn't scanned the station since (E-stop) or the leaves are
  // still closing: it still stands still.
  if (state === 'doorOpen') return 'stopped';
  // After an E-stop the equipment stands frozen in mid-cycle until the next Start.
  return s.plant.estop && state !== 'fault' ? 'stopped' : state;
}

export class LineStateTracker {
  line: { state: MachineState; since: number };
  readonly stations: TrackedStation[];
  readonly doors: TrackedDoor[];
  /** The last change's number. */
  rev = 0;
  /** Changes up to this number are no longer kept. */
  dropped = 0;
  private events: LineEvent[] = [];
  private readonly wait: number;
  private readonly keep: number;

  constructor(
    private readonly cfg: LineConfig,
    s: SimState,
    opts: LineTrackerOptions = {},
  ) {
    this.wait = opts.wait ?? WAIT_REPORTED;
    this.keep = opts.keep ?? MAX_LINE_EVENTS;
    const z = zones(cfg);
    this.line = { state: s.plc.machine, since: s.plc.stateSince };
    this.stations = s.plc.stations.map((st, i) => ({ id: st.id, door: z.stations[i].door, state: stationState(s, cfg, i), since: s.plant.t, waiting: null }));
    this.doors = GUARD_DOORS.map((d, i) => ({ id: d.id, open: s.plc.doors[i] !== null, since: s.plc.doors[i] }));
  }

  /** Takes in the state after a PLC scan. */
  observe(s: SimState): void {
    const { t } = s.plant;
    const { plc } = s;
    if (plc.machine !== this.line.state) {
      this.line = { state: plc.machine, since: plc.stateSince };
      this.add({ kind: 'line', id: this.cfg.id, state: plc.machine, t: plc.stateSince });
    }
    this.stations.forEach((st, i) => {
      const now = stationState(s, this.cfg, i);
      if (now === st.state) {
        st.waiting = null;
        return;
      }
      let since = t;
      if (now === 'waiting') {
        st.waiting ??= t;
        if (t - st.waiting < this.wait) return;
        since = st.waiting;
      }
      st.waiting = null;
      Object.assign(st, { state: now, since });
      this.add({ kind: 'station', id: st.id, state: now, t: since });
    });
    this.doors.forEach((d, i) => {
      const open = plc.doors[i] !== null;
      if (open === d.open) return;
      Object.assign(d, { open, since: plc.doors[i] ?? t });
      this.add({ kind: 'door', id: d.id, open, t: d.since! });
    });
  }

  /** The changes after number `n` that are kept, oldest first. */
  after(n: number): LineEvent[] {
    const from = this.events.findIndex((e) => e.n > n);
    return from < 0 ? [] : this.events.slice(from);
  }

  private add(e: LineChange): void {
    this.events.push({ ...e, n: ++this.rev });
    if (this.events.length > this.keep) {
      this.events.splice(0, this.events.length - this.keep);
      this.dropped = this.events[0].n - 1;
    }
  }
}
