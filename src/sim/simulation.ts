import { LINE, type LineConfig } from './config';
import { createPlant, stepPlant } from './plant';
import { applyCommand } from './commands';
import { buildFrame } from './frame';
import { createPlc, scanPlc } from './plc';
import type { IncidentChange } from './incidents';
import { type OddityChange, stepOddities } from './oddities';
import type { Command, Frame } from './protocol';
import { createPeople, shiftAt, stepPeople, updateScene } from './people';
import { stepWarnings } from './warnings';
import type { SceneState, SimEvent, SimState } from './types';

export interface SimOptions {
  seed?: number;
  /** Wall-clock time that sim time 0 corresponds to (for event timestamps). */
  epochMs?: number;
  cfg?: LineConfig;
  /** Scene seed (camera mounts, wear; see SceneState). Default: the sim seed. */
  sceneSeed?: number;
  /** Default: daylight. */
  lighting?: SceneState['lightingMode'];
  /** Default: by the clock. */
  shift?: SceneState['shiftMode'];
  /** The hall's local clock, ms ahead of UTC. */
  localOffsetMs?: number;
  /** Visible incidents happen by themselves (with faults on). Default: yes. */
  incidents?: boolean;
  /** So do harmless oddities. Default: yes. */
  oddities?: boolean;
  /** The operators clean and service the machines when it is due (with faults on). Default: yes. */
  maintenance?: boolean;
}

/** Headless line: plant + PLC + MES, stepped in fixed increments. Pure; no timers or DOM. */
export class Simulation {
  readonly cfg: LineConfig;
  state: SimState;
  private acc = 0;
  private tick = 0;
  private readonly stepsPerScan: number;

  constructor(opts: SimOptions = {}) {
    this.cfg = opts.cfg ?? LINE;
    const rng = { seed: opts.seed ?? 1 };
    const epochMs = opts.epochMs ?? 0;
    const sceneSeed = (opts.sceneSeed ?? opts.seed ?? 1) >>> 0;
    const shiftMode = opts.shift ?? 'clock';
    const lightingMode = opts.lighting ?? 'day';
    const localOffsetMs = opts.localOffsetMs ?? 0;
    const shift = shiftMode === 'clock' ? shiftAt(epochMs + localOffsetMs) : shiftMode;
    this.state = {
      epochMs,
      scene: { seed: sceneSeed, lighting: lightingMode === 'shift' ? shift : lightingMode, lightingMode, shift, shiftMode, localOffsetMs },
      // From the sim seed: what the operators do decides how long stops last.
      people: createPeople(opts.seed ?? 1, shift),
      rng,
      plant: createPlant(this.cfg, rng),
      plc: createPlc(this.cfg),
      mes: { identifiers: {}, good: 0, rejected: 0, rejectsByCause: {}, movers: {}, retests: 0, events: [] },
    };
    this.state.plant.incidents.natural = opts.incidents ?? true;
    this.state.plant.oddities.natural = opts.oddities ?? true;
    this.state.plant.upkeep.planned = opts.maintenance ?? true;
    this.stepsPerScan = Math.round(this.cfg.plcScan / this.cfg.plantDt);
  }

  command(cmd: Command, origin = 'local'): boolean {
    return applyCommand(this.state, this.cfg, cmd, origin);
  }

  /** Advances sim time by `seconds` (real time when driven by the server host). */
  advance(seconds: number): void {
    const dt = this.cfg.plantDt;
    this.acc += seconds;
    while (this.acc >= dt) {
      this.acc -= dt;
      stepPlant(this.state.plant, this.cfg, this.state.rng, dt);
      if (++this.tick % this.stepsPerScan === 0) {
        scanPlc(this.state, this.cfg, this.cfg.plcScan);
        this.stepHall(this.cfg.plcScan);
      }
    }
  }

  /** The hall around the line: the shift, its lighting and the operators. */
  private stepHall(dt: number): void {
    updateScene(this.state);
    stepPeople(this.state.people, this.state.plant, this.cfg, this.state.scene.shift, dt);
    stepWarnings(this.state.plant, this.cfg, dt);
    stepOddities(this.state.plant, this.cfg, dt);
  }

  drainEvents(): SimEvent[] {
    const e = this.state.mes.events;
    this.state.mes.events = [];
    return e;
  }

  /** What has happened to the visible incidents since the last call. */
  drainIncidents(): IncidentChange[] {
    const log = this.state.plant.incidents.log;
    this.state.plant.incidents.log = [];
    return log;
  }

  /** The same for what only looks odd. */
  drainOddities(): OddityChange[] {
    const log = this.state.plant.oddities.log;
    this.state.plant.oddities.log = [];
    return log;
  }

  frame(): Frame {
    return buildFrame(this.state, this.cfg);
  }
}
