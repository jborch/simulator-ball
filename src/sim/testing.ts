// Helpers for tests.
import { LINE, type LineConfig } from './config';
import type { Simulation } from './simulation';
import { type Warning, acceptWarning, raiseWarning } from './warnings';

/** A copy of the line config without random faults and with a batch that never runs out. */
export function steadyConfig(mutate?: (c: LineConfig) => void): LineConfig {
  const cfg: LineConfig = structuredClone(LINE);
  cfg.faults.enabled = false;
  cfg.batch.size = 1_000_000;
  mutate?.(cfg);
  return cfg;
}

/** Has someone look at a station, as if they had just read the warning on the HMI. */
export function sendTo(s: Simulation, station: string): Warning {
  const { warning } = raiseWarning(s.state.plant, s.cfg, { command: 'check', station })!;
  acceptWarning(s.state.plant, s.cfg, warning);
  return warning;
}
