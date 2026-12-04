// Cleaning and maintenance. As the line runs, each machine gets dirty (plastic dust and crumbs, which
// a camera sees) and wears (joints work loose, grease dries out, which nobody sees). Both make stops
// more likely: dirt makes the feeders, the dial and the orienter jam, and wear makes the robots fail
// and brings on the early signs of a stop (incidents.ts).
//
// Cleaning or servicing a machine takes an operator a minute or two behind its open guard door, where
// everything stands still meanwhile. So there is a choice: stop for it now, or run on and risk a longer
// stop later. With planned maintenance on, each shift does it when it finds it is due (STYLE in people.ts),
// and sooner when the line stands still anyway.
import type { LineConfig } from './config';
import { GUARD_DOORS } from './guards';
import { putRight } from './incidents';
import { tidy } from './oddities';
import { type RngState, uniform } from './rng';
import type { PlantState } from './types';
import { cleaned } from './warnings';

export type Job = 'clean' | 'service';

/** The state of a machine: one per guard door, in the same order. */
export interface Machine {
  /** 0 clean, 1 as dirty as it gets; and 0 just serviced, 1 long overdue. */
  dirt: number;
  wear: number;
  /** How fast it gets dirty this time, relative to the usual. */
  soiling: number;
  /** What is to be done to it, the work that takes (s) and what is left of it. */
  job: Job | null;
  /** The operators decided on it themselves. */
  planned: boolean;
  total: number;
  left: number;
  /** How dirty it was when the cleaning began. */
  before: number;
}

export interface UpkeepState {
  machines: Machine[];
  /** The operators do it on their own when it is due. */
  planned: boolean;
  /** Own random stream. */
  rng: RngState;
}

/** The machines are somewhere between one cleaning (and service) and the next. */
export function createUpkeep(seed: number, cfg: LineConfig): UpkeepState {
  const rng = { seed: (seed ^ 0xc1ea4) | 0 };
  const machines = GUARD_DOORS.map(
    (): Machine => ({ dirt: uniform(rng, 0, 0.6), wear: uniform(rng, 0, 0.7), soiling: uniform(rng, ...cfg.upkeep.soiling), job: null, planned: false, total: 0, left: 0, before: 0 }),
  );
  return { machines, planned: false, rng };
}

/** How much more likely something is to go wrong than usual, at this much dirt or wear. */
export const risk = (cfg: LineConfig, k: number) => cfg.upkeep.risk[0] + cfg.upkeep.risk[1] * k + cfg.upkeep.risk[2] * k * k;

/** The same for the machine behind a door: of what dirt jams, and of what wears. */
export const dirtRisk = (p: PlantState, cfg: LineConfig, door: number) => risk(cfg, p.upkeep.machines[door].dirt);
export const wearRisk = (p: PlantState, cfg: LineConfig, door: number) => risk(cfg, p.upkeep.machines[door].wear);

/** The id an operator is called to a machine by, and which of the two kits they need for a call. */
export const upkeepCall = (job: Job, door: number) => `${job}-${door}`;
export const kitFor = (call: string): Job | null => (call.startsWith('clean-') ? 'clean' : call.startsWith('service-') ? 'service' : null);

/** Has a machine cleaned or serviced. Returns false if someone is already at it. */
export function order(p: PlantState, cfg: LineConfig, door: number, job: Job, planned = false): boolean {
  const m = p.upkeep.machines[door];
  if (!m || (m.job && m.left < m.total)) return false;
  m.job = job;
  m.planned = planned;
  m.total = m.left = uniform(p.upkeep.rng, ...cfg.upkeep[job]);
  m.before = m.dirt;
  return true;
}

/** What most needs doing, if anything is due: `at` is how far each may go. */
export function orderDue(p: PlantState, cfg: LineConfig, at: Record<Job, number>): void {
  let most = 1;
  let due: { door: number; job: Job } | null = null;
  p.upkeep.machines.forEach((m, door) => {
    for (const [job, k] of [['clean', m.dirt / at.clean], ['service', m.wear / at.service]] as const) {
      if (k >= most) [most, due] = [k, { door, job }];
    }
  });
  if (due) order(p, cfg, (due as { door: number; job: Job }).door, (due as { door: number; job: Job }).job, true);
}

/** The machines get dirty and wear while the line runs. */
export function stepUpkeep(p: PlantState, cfg: LineConfig, dt: number): void {
  if (p.beltSpeed <= 0.01) return;
  for (const m of p.upkeep.machines) {
    m.dirt = Math.min(1, m.dirt + (m.soiling * dt) / (3600 * cfg.upkeep.dirtyAfter));
    m.wear = Math.min(1, m.wear + dt / (3600 * cfg.upkeep.wornAfter));
  }
}

/** The operators at work on a machine. */
export function workOnMachines(p: PlantState, cfg: LineConfig, dt: number): void {
  p.upkeep.machines.forEach((m, door) => {
    if (!m.job || !p.attended.includes(upkeepCall(m.job, door))) return;
    if (m.left === m.total) m.before = m.dirt;
    m.left = Math.max(0, m.left - dt);
    if (m.job === 'clean') m.dirt = (m.before * m.left) / m.total;
    if (m.left > 0) return;
    // (Should the same be ordered again at once, that begins when they next look up.)
    p.attended = p.attended.filter((id) => id !== upkeepCall(m.job!, door));
    tidy(p, door, m.job);
    if (m.job === 'clean') cleaned(p, door, m.before);
    // Whoever goes over a machine comes across what is working loose, and sweeps up the shavings.
    putRight(p, cfg, door, (kind) => m.job === 'service' || kind === 'debris');
    if (m.job === 'clean') m.soiling = uniform(p.upkeep.rng, ...cfg.upkeep.soiling);
    else m.wear = 0;
    m.job = null;
  });
}

/** Risk of the early signs of a stop behind a door: some come of dirt, most of wear. */
export const signRisk = (p: PlantState, cfg: LineConfig, door: number) => 0.3 * dirtRisk(p, cfg, door) + 0.7 * wearRisk(p, cfg, door);
