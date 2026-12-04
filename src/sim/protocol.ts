// Messages between the simulation host (the Node server, src/server) and its viewers (the
// browser), sent as JSON text over a WebSocket at /ws.
import type { ReporterStatus } from '../catchai/reporter';
import type { PartType } from './config';
import type { IncidentKind } from './incidents';
import type { OddityKind } from './oddities';
import type { Act } from './people';
import type { AlarmId, Batch, MachineState, Orienter, Robot, SceneState, SimEvent, SimState, StationStatus, Tag } from './types';
import type { Job } from './upkeep';
import type { Warning, WarningCommand, WarningResult, lamp } from './warnings';

export type Command =
  | { type: 'start' }
  | { type: 'stop' }
  | { type: 'hold' }
  | { type: 'unhold' }
  | { type: 'abort' }
  | { type: 'reset' }
  | { type: 'speed'; percent: number }
  /** Ends the current batch early: stop loading and run the line empty. */
  | { type: 'endBatch' }
  | { type: 'batchSize'; size: number }
  | { type: 'autoBatch'; on: boolean }
  /** Injects a fault on a robot or feeder (by id) for testing and demos. */
  | { type: 'fault'; target: string }
  /**
   * Starts a visible incident (incidents.ts) near a station, or a random one. Only the cameras see
   * it: it raises no alarm and isn't logged as an event until it stops something. `seconds`: how long a
   * gradual one takes to develop.
   */
  | { type: 'incident'; kind: IncidentKind; station?: string; seconds?: number }
  /** A warning as the video system sends it (warnings.ts): it shows on an HMI. And withdrawing one nobody has accepted yet. */
  | { type: 'warn'; command: WarningCommand; station: string; message?: string }
  | { type: 'cancelWarning'; id: number }
  /** Whether visible incidents also happen by themselves. */
  | { type: 'incidents'; natural: boolean }
  /** Starts something that looks odd but leads to nothing (oddities.ts), in view of a station's camera or any; and whether they come about by themselves. */
  | { type: 'oddity'; kind: OddityKind; station?: string }
  | { type: 'oddities'; natural: boolean }
  /** Has the machine behind a guard door ("DOOR3") cleaned or serviced (upkeep.ts); and whether the operators do it on their own when it is due. */
  | { type: 'maintain'; door: string; job: Job }
  | { type: 'maintenance'; planned: boolean }
  /** Changes the surroundings: the shift, the lighting, or a new scene seed (camera mounts, wear). */
  | { type: 'scene'; shift?: SceneState['shiftMode']; lighting?: SceneState['lightingMode']; seed?: number };

export interface MoverFrame {
  id: number;
  s: number;
  v: number;
  status: Tag['status'];
  parts: PartType[];
  /** Physical item in the fixture: SR id and the GS1 identifier marked on it. */
  srId: number | null;
  mark: string | null;
  laps: number;
  lastLap: number | null;
  /** Its pen's housing is of an odd batch (oddities.ts). */
  odd?: boolean;
}

export interface RobotFrame {
  a: number;
  r: number;
  z: number;
  phase: Robot['phase'];
  /** Parts in the gripper (a picked pen shows its parts), or null. */
  holding: PartType[] | null;
  /** What is printed on the held housing or pen, if anything. */
  label: string | null;
  /** It holds a housing of an odd batch, or a pen with one. */
  odd?: boolean;
}

export interface StationFrame {
  id: string;
  status: StationStatus;
  gateClosed: boolean;
  moverId: number | null;
  /** 0..1 through the current cycle, null when not working. */
  progress: number | null;
  /** The station's robots, in the order of its definition. */
  robots: RobotFrame[];
  /** The station's laser marker is firing. */
  laser: boolean;
  /** Seconds of repair work left on the robot being repaired, else on the station's worst fault, or 0. */
  fault: number;
  scrap: number;
}

/** A visible incident as drawn (see Incident in incidents.ts). */
export interface IncidentFrame {
  id: number;
  kind: IncidentKind;
  station: string;
  /** How far it has developed, 0..1, and the equipment it is on. */
  k: number;
  target?: string;
  moverId?: number;
  s?: number;
  offset?: number;
  parts?: PartType[];
  odd?: boolean;
  part?: PartType;
  a?: number;
  r?: number;
  angle: number;
}

/** Something that looks odd (see Oddity in oddities.ts). */
export interface OddityFrame {
  id: number;
  kind: OddityKind;
  station: string;
  door: number;
  leaf: number;
  spot?: number;
  look: number;
}

/** A warning from the video system (see Warning in warnings.ts). */
export interface WarningFrame {
  id: number;
  command: WarningCommand;
  station: string;
  hmi: number;
  message: string;
  state: Warning['state'];
  /** Once it is closed. */
  result: WarningResult | null;
  note: string;
  /** Sim time it was raised. */
  t: number;
}

/** An operator (see Person in people.ts): feet and heading in plan coordinates. */
export interface PersonFrame {
  id: number;
  x: number;
  y: number;
  heading: number;
  /** Speed, and distance walked so far (drives the steps). */
  v: number;
  walked: number;
  /** 0 standing, 1 sitting. */
  sit: number;
  act: Act;
  /** Finished trays in their hands. */
  carry: number;
  /** The kit they have with them, and whether it stands on the floor beside them. */
  kit: Job | null;
  down: boolean;
}

export interface Frame {
  t: number;
  scene: SceneState;
  people: PersonFrame[];
  /** The airlock door: 0 shut, 1 open. */
  door: number;
  /** The cart for finished trays, and how many are on it; null while it is out of the hall. */
  cart: { x: number; y: number; heading: number; trays: number } | null;
  incidents: IncidentFrame[];
  /** How many incidents have led to a stop, how many were put right before they did, and whether they happen by themselves. */
  incidentStats: { stops: number; averted: number; natural: boolean };
  oddities: OddityFrame[];
  /** Whether oddities come about by themselves. */
  oddityStats: { natural: boolean };
  /** The lamps on the HMIs, the last few closed warnings and the open ones (oldest first), and how many have ended how. */
  warnings: { lamps: ReturnType<typeof lamp>[]; list: WarningFrame[]; count: Record<WarningResult, number> };
  /** The machines in the order of their doors: how dirty and worn each is, and what is being done (or is to be done) about it. */
  upkeep: { planned: boolean; machines: { dirt: number; wear: number; job: Job | null; left: number }[] };
  /** Loop position of the belt's splice. */
  splice: number;
  epochMs: number;
  machine: MachineState;
  speed: number;
  speedTarget: number;
  beltSpeed: number;
  movers: MoverFrame[];
  stations: StationFrame[];
  /** `odd`: which of the items are housings of an odd batch. */
  feeders: { id: string; items: number[]; jam: number; odd?: number[] }[];
  /** EM13: what it's doing, and 0..1 through turning and measuring the current part. */
  orienter: { phase: Orienter['phase']; progress: number };
  /**
   * Housing dial: each position's housing (0 none, 1 loaded, 2 labelled, 3 checked OK, 4 NOK)
   * (`odd`: those of an odd batch) and the label printed on it, 0..1 through an index turn, and which positions are working.
   */
  dial: { odd: number[]; slots: number[]; labels: (string | null)[]; turn: number; roll: number; active: { load: boolean; label: boolean; inspect: boolean; eject: boolean } };
  /** Seconds of work left on each alarm (dial, label roll, orienter, destacker, belt), 0 when clear. */
  alarms: Record<AlarmId, number>;
  /** What the operators are working on (see Call in people.ts); other stops wait for one. */
  attended: string[];
  /** Guard doors in order: 0 shut, to ±1 open (the sign is the half that is open, toward -x or +x). */
  guards: number[];
  /** Spring base conveyor: part positions (loop coordinate) and each cup: 0 empty, 1 full, 2 filling. */
  distribution: { items: number[]; cups: number[] };
  /**
   * EM41's cartridge supply: pockets taken from the tub (all of them while it's being changed),
   * seconds left of a tub change, EM00's robot, and each collet's [loop position, full 0/1].
   */
  cartridges: { used: number; changing: number; robot: RobotFrame; collets: [number, number][] };
  /**
   * Tray being filled, the trays on the conveyor ([position, pens, state 0 moving, 1 being checked
   * by EM61, 2 good, 3 rejected]), how many good ones have come off it and how many of those are
   * still on the outfeed stack, and how many went into the reject rack. `odd`: the pockets with a
   * housing of an odd batch, in the tray being filled, those on the conveyor and the top one of the stack.
   */
  tray: { odd: number[]; lineOdd: number[][]; topOdd: number[]; count: number; changing: number; line: [number, number, number][]; stacked: number; waiting: number; rejected: number; stack: number };
  batch: Batch | null;
  /** Applies to the next batch. */
  batchSettings: { size: number; autoNext: boolean };
  counters: {
    good: number;
    rejected: number;
    /** Pens sent round for a retest. */
    retests: number;
    traysOut: number;
    bins: Record<string, number>;
  };
}

/** Client → host. */
export type ToHost =
  | { type: 'command'; command: Command; origin: string }
  | { type: 'snapshot' }
  /** Turns CATCH.AI reporting on or off for the line. */
  | { type: 'catchai'; enabled: boolean };

/**
 * An object a camera sees, from the scene itself (ground truth, for demos of object annotations):
 * its box in fractions of the frame from the top left, [x, y, width, height].
 */
export interface CameraObject {
  cls: 'mover' | 'person' | 'robot' | 'pen' | 'part';
  id: string;
  box: [number, number, number, number];
}

/** Host → client. On connect a viewer gets the current frame, recent events and reporting status. */
export type ToClient =
  | { type: 'snapshot'; state: SimState }
  | { type: 'frame'; frame: Frame }
  | { type: 'events'; events: SimEvent[] }
  /** Reporting status, about once a second; null when reporting is off. */
  | { type: 'catchai'; status: ReporterStatus | null }
  /** Objects in a camera feed's view at `time` (ISO 8601, when that video frame was rendered). */
  | { type: 'objects'; camera: string; time: string; objects: CameraObject[] };
