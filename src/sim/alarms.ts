// Alarms: equipment other than the robots and feeders that stops until the operator has seen to it
// (the housing dial jams, EM31's label roll runs out, the EM13 orienter faults, the tray destacker
// runs empty or jams, the belt stops). The plant raises an alarm with the work it takes to clear; the
// equipment holds still until an operator has come and done it (repairs.ts). The PLC reports each
// alarm as a station event when it comes and goes.
import type { LineConfig } from './config';
import { repairTime } from './devices';
import { JAM_NOTICED, accessTo, jamReported } from './incidents';
import { carrierId, emit, now, processId, subProcessId, trayProcessId } from './machine';
import type { RngState } from './rng';
import type { AlarmId, PlantState, SimState, StationCode } from './types';

export function createAlarms(): Record<AlarmId, number> {
  return { dialJam: 0, labelRoll: 0, orienter: 0, destacker: 0, trayJam: 0, belt: 0 };
}

/** Repair (or refill) time of each alarm. */
function repairOf(cfg: LineConfig, id: AlarmId): [number, number] {
  const f = cfg.faults;
  return { dialJam: f.dialRepair, labelRoll: f.rollChange, orienter: f.orienterRepair, destacker: f.stackRefill, trayJam: f.trayJamRepair, belt: f.beltRepair }[id];
}

/** Raises an alarm (if it isn't up already) that takes an operator this long to clear. */
export function raise(p: PlantState, cfg: LineConfig, rng: RngState, id: AlarmId): void {
  if (p.alarms[id] > 0) return;
  p.alarms[id] = repairTime(rng, repairOf(cfg, id));
}

/** Where each alarm is reported, and what it says when it comes and goes. */
const REPORT: Record<AlarmId, { device: (cfg: LineConfig) => string; on: [StationCode, string]; off: [StationCode, string] }> = {
  dialJam: { device: (c) => subProcessId(c, c.dial.load), on: ['dialJam', 'Dial jam: operator called'], off: ['dialJamCleared', 'Dial jam cleared'] },
  labelRoll: { device: (c) => subProcessId(c, c.dial.label), on: ['labelRollEmpty', 'Label roll empty: operator called'], off: ['labelRollChanged', 'Label roll changed'] },
  orienter: { device: (c) => subProcessId(c, c.orienter), on: ['orienterFault', 'Orienter fault: operator called'], off: ['orienterFaultCleared', 'Orienter fault cleared'] },
  destacker: { device: (c) => trayProcessId(c), on: ['destackerEmpty', 'Tray destacker empty: operator called'], off: ['destackerRefilled', 'Tray destacker refilled'] },
  trayJam: { device: (c) => trayProcessId(c), on: ['trayJam', 'Tray stuck in the destacker: operator called'], off: ['trayJamCleared', 'Destacker jam cleared'] },
  belt: { device: (c) => c.id, on: ['beltFault', 'Belt stopped: operator called'], off: ['beltFaultCleared', 'Belt fault cleared'] },
};

/** PLC: reports alarms and stuck movers coming and going, and each cartridge EM00 drops. */
export function scanAlarms(s: SimState, cfg: LineConfig): void {
  const { plant, plc } = s;
  for (const id of Object.keys(plant.alarms) as AlarmId[]) {
    const up = plant.alarms[id] > 0;
    if (up === !!plc.alarms[id]) continue;
    plc.alarms[id] = up;
    const r = REPORT[id];
    const [code, message] = up ? r.on : r.off;
    emit(s, { kind: 'station', process: r.device(cfg), code, message, logged: now(s) });
  }
  // A mover that stands still although the belt runs and the way is clear is stuck: an operator is called.
  for (const x of plant.incidents.list) {
    if (x.kind !== 'jam' || x.still! < JAM_NOTICED || plc.stuck.some((y) => y.incident === x.id)) continue;
    x.seen ??= { ...accessTo(plant, cfg, x), waited: 0 };
    jamReported(plant, x);
    const process = processId(cfg, cfg.stations[plant.gateOrder[plant.movers[x.moverId! - 1].nextGate]]);
    plc.stuck.push({ incident: x.id, moverId: x.moverId!, process });
    emit(s, { kind: 'station', process, code: 'moverJam', message: 'Mover stuck: operator called', carrier: carrierId(x.moverId!), logged: now(s) });
  }
  for (const j of plc.stuck.filter((y) => !plant.incidents.list.some((x) => x.id === y.incident))) {
    plc.stuck.splice(plc.stuck.indexOf(j), 1);
    emit(s, { kind: 'station', process: j.process, code: 'moverJamCleared', message: 'Stuck mover cleared', carrier: carrierId(j.moverId), logged: now(s) });
  }
  const misses = plant.cartridges.misses;
  for (; plc.misses < misses; plc.misses++) {
    emit(s, { kind: 'station', process: subProcessId(cfg, cfg.cartridges.denest), code: 'pickMiss', message: 'Cartridge dropped at pick (scrapped)', logged: now(s) });
  }
}
