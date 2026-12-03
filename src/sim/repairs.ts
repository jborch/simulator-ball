// What stops and waits for an operator: robots, feeders and other equipment. Each stop has an
// amount of work, in seconds, which only goes down while someone is at it (`PlantState.attended`,
// set by people.ts).
import type { LineConfig } from './config';
import { nextFailure } from './devices';
import { repaired, stepCare } from './incidents';
import type { RngState } from './rng';
import type { AlarmId, PlantState } from './types';
import { workOnMachines } from './upkeep';

/**
 * The operators at work. It goes on whether or not the line runs, also during an E-stop (what they
 * repair then stays still until the line is started).
 */
export function stepRepairs(p: PlantState, cfg: LineConfig, rng: RngState, dt: number): void {
  if (p.attended.length === 0) return;
  const work = (id: string, left: number) => {
    if (left === 0 || !p.attended.includes(id)) return left;
    const now = Math.max(0, left - dt);
    if (now === 0) repaired(p, id);
    return now;
  };
  p.stations.forEach((st, i) =>
    st.robots.forEach((r, k) => {
      const left = work(cfg.stations[i].robots![k].id, r.fault);
      if (left === 0 && r.fault > 0) {
        r.faultKind = 'axis';
        r.nextFault = nextFailure(rng, cfg.faults.robotMtbf);
      }
      r.fault = left;
    }),
  );
  for (const f of p.feeders) f.jam = work(f.id, f.jam);
  for (const id of Object.keys(p.alarms) as AlarmId[]) {
    const left = work(id, p.alarms[id]);
    // A changed roll or refilled stack is full again.
    if (left === 0 && p.alarms[id] > 0) {
      if (id === 'labelRoll') p.dial.roll = cfg.faults.labelRoll;
      if (id === 'destacker') p.tray.stack = cfg.faults.trayStack;
    }
    p.alarms[id] = left;
  }
  stepCare(p, dt);
  workOnMachines(p, cfg, dt);
}
