// INCIDENTS_APART: for evaluating a video system, the visible incidents (incidents.ts) and harmless
// oddities (oddities.ts) that come about by themselves keep apart, one at a time in view of each
// camera, so that whatever a detector finds there can only be the one. What is injected by hand is
// left as it is.
import type { LineConfig } from './config';
import { forward, trackLength } from './track';
import type { PlantState } from './types';

/** Seconds of running until one that had nowhere to go tries again. */
export const RETRY = 10;

const camerasCache = new WeakMap<LineConfig, Map<string, string>>();

/** The camera station (cfg.incidents.stations) whose camera sees a station: itself, or the nearest one along the loop. */
export function cameraOf(cfg: LineConfig, station: string): string {
  let map = camerasCache.get(cfg);
  if (!map) {
    const L = trackLength(cfg.track);
    const at = (id: string) => cfg.stations.find((d) => d.id === id)!.s;
    const apart = (a: number, b: number) => Math.min(forward(a, b, L), forward(b, a, L));
    const cams = cfg.incidents.stations;
    map = new Map(cfg.stations.map((d) => [d.id, cams.includes(d.id) ? d.id : cams.reduce((a, b) => (apart(at(b), d.s) < apart(at(a), d.s) ? b : a))]));
    camerasCache.set(cfg, map);
  }
  return map.get(station) ?? station;
}

/** Camera stations where a visible incident (a stuck mover is not one: the PLC reports it) or an oddity is about now. */
export function busyCameras(p: PlantState, cfg: LineConfig): Set<string> {
  const busy = new Set<string>();
  for (const x of p.incidents.list) if (x.kind !== 'jam') busy.add(cameraOf(cfg, x.station));
  for (const x of p.oddities.list) busy.add(cameraOf(cfg, x.station));
  return busy;
}
