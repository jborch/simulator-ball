// Builds the compact per-frame view of the state that clients render (~30 Hz).
import type { LineConfig } from './config';
import { CART } from './floor';
import { HMIS, zones } from './guards';
import type { Frame, RobotFrame, StationFrame } from './protocol';
import { tubSize } from './cartridges';
import type { CartridgeCell, Dial, Orienter, PlantState, PlantStation, Robot, SimState } from './types';
import { lamp } from './warnings';

/**
 * Positions go out to 0.1 mm and speeds to 1 mm/s: far finer than anyone can see, and it keeps
 * a frame (30 a second, per viewer) about a third smaller than full-precision floats.
 */
const mm = (x: number) => Math.round(x * 1e4) / 1e4;
const r3 = (x: number) => Math.round(x * 1e3) / 1e3;

function robotFrame(r: Robot): RobotFrame {
  const held = r.holding;
  const label = held?.kind === 'pen' ? held.load.mark || null : held?.kind === 'part' ? (held.label ?? null) : null;
  const odd = held?.kind === 'pen' ? held.load.odd : held?.odd;
  return { a: mm(r.a), r: mm(r.r), z: mm(r.z), phase: r.phase, holding: held ? (held.kind === 'pen' ? [...held.load.parts] : [...held.parts]) : null, label, ...(odd ? { odd } : {}) };
}

/** 0..1 through the camera's current cycle, or null when it isn't inspecting. */
function cameraProgress(cfg: LineConfig, ps: PlantStation, i: number): number | null {
  const c = ps.camera?.cycle;
  const def = cfg.stations[i];
  const total = def.mech + def.fixed;
  if (!c || total <= 0) return null;
  return 1 - (Math.max(0, c.mechLeft) + Math.max(0, c.fixedLeft)) / total;
}

/** 0..1 through turning and measuring the current spring base. */
function orienterProgress(cfg: LineConfig, o: Orienter): number {
  const { mech, fixed } = cfg.orienter;
  if (o.phase === 'turning') return (1 - o.mechLeft / mech) * (mech / (mech + fixed));
  if (o.phase === 'measuring') return (mech + fixed - Math.max(0, o.fixedLeft)) / (mech + fixed);
  return o.phase === 'idle' ? 0 : 1;
}

/** Which of them are of an odd batch. */
const oddOnes = (list: readonly ({ odd?: boolean } | null)[]) => list.flatMap((x, i) => (x?.odd ? [i] : []));

/** The dial's housings by position, with what is printed on them, and what each position is doing. */
function dialFrame(cfg: LineConfig, d: Dial, still: boolean): Frame['dial'] {
  const state = (x: Dial['slots'][number]) => (!x ? 0 : x.ok === false ? 4 : x.inspected ? 3 : x.label ? 2 : 1);
  const running = (op: keyof Dial['jobs']) => !still && d.jobs[op] !== null && d.jobs[op] !== 'done';
  return {
    slots: d.slots.map(state),
    odd: oddOnes(d.slots),
    labels: d.slots.map((x) => x?.label ?? null),
    turn: d.phase === 'index' ? 1 - Math.max(0, d.turn) / cfg.dial.index : 0,
    roll: d.roll,
    active: { load: running('load'), label: running('label'), inspect: running('inspect'), eject: running('eject') },
  };
}

/** EM41's cartridge supply: tub, EM00's robot (as its gantry's frame) and the collets. */
function cartridgeFrame(cfg: LineConfig, c: CartridgeCell): Frame['cartridges'] {
  const r = c.robot;
  return {
    used: c.tub?.used ?? tubSize(cfg),
    changing: c.changing,
    robot: { a: mm(r.a), r: mm(r.r), z: mm(r.z), phase: r.phase, holding: r.holding && !['toPocket', 'down', 'grip'].includes(r.step) ? ['cartridge'] : null, label: null },
    collets: c.collets.map((x) => [mm(x.u), x.cartridge ? 1 : 0]),
  };
}

/** Work left on the robot an operator is repairing, else on the one that needs most. */
function stationFault(cfg: LineConfig, p: PlantState, i: number): number {
  const { robots } = p.stations[i];
  const k = robots.findIndex((r, n) => r.fault > 0 && p.attended.includes(cfg.stations[i].robots![n].id));
  return k >= 0 ? robots[k].fault : Math.max(0, ...robots.map((r) => r.fault));
}

/** The cart: in its place, or in front of whoever pushes it. */
function cartFrame(s: SimState): Frame['cart'] {
  const { cart, list } = s.people;
  const by = list.find((p) => p.push);
  if (cart.at === 'out') return null;
  const at = by ?? { ...CART.stand, heading: -Math.PI / 2 };
  return { x: r3(at.x + CART.ahead * Math.cos(at.heading)), y: r3(at.y + CART.ahead * Math.sin(at.heading)), heading: r3(at.heading), trays: cart.trays };
}

/** Closed warnings that go out with the open ones. */
const RECENT_WARNINGS = 4;

function warningsFrame(p: PlantState): Frame['warnings'] {
  const { list, closed, count } = p.warnings;
  return {
    lamps: HMIS.map((_, hmi) => lamp(p, hmi)),
    list: [...closed.slice(-RECENT_WARNINGS), ...list].map(({ id, command, station, hmi, message, state, result, note, t }) => ({ id, command, station, hmi, message, state, result: state === 'closed' ? result : null, note: state === 'closed' ? note : '', t: r3(t) })),
    count: { ...count },
  };
}

export function buildFrame(s: SimState, cfg: LineConfig): Frame {
  const { plant, plc, mes } = s;
  const zone = zones(cfg);
  const stations: StationFrame[] = plc.stations.map((st, i) => {
    const ps = plant.stations[i];
    const open = plant.guards[zone.stations[i].door].k > 0;
    return {
      id: st.id,
      // The guard is shown as it is, also while the PLC isn't scanning the stations (E-stop).
      status: open && ps.robots.length && !ps.robots.some((r) => r.fault > 0) ? 'doorOpen' : st.status,
      gateClosed: ps.gateClosed,
      moverId: st.moverId,
      progress: cameraProgress(cfg, ps, i),
      robots: ps.robots.map(robotFrame),
      fault: stationFault(cfg, plant, i),
      laser: ps.laser !== null && !open,
      scrap: plant.scrap[st.id] ?? 0,
    };
  });
  return {
    t: plant.t,
    scene: { ...s.scene },
    people: s.people.list.map((p) => ({
      id: p.id,
      x: r3(p.x),
      y: r3(p.y),
      heading: r3(p.heading),
      v: r3(p.v),
      walked: r3(p.walked),
      sit: r3(p.sit),
      act: p.act,
      carry: p.carry,
      kit: p.kit,
      down: p.kit !== null && p.goal.type === 'call' && p.path.length === 0,
    })),
    door: r3(s.people.door),
    cart: cartFrame(s),
    incidents: plant.incidents.list.map(({ t: _t, growth: _g, breaks: _b, work: _w, stop: _stop, seen: _seen, still: _still, pen: _pen, ...rest }) => ({
      ...rest,
      k: r3(rest.k),
      ...(rest.s !== undefined ? { s: mm(rest.s) } : {}),
      ...(rest.offset !== undefined ? { offset: mm(rest.offset) } : {}),
      angle: r3(rest.angle),
    })),
    incidentStats: { stops: plant.incidents.stops, averted: plant.incidents.averted, natural: plant.incidents.natural },
    oddities: plant.oddities.list.map(({ id, kind, station, door, leaf, spot, look }) => ({ id, kind, station, door, leaf, ...(spot !== undefined ? { spot } : {}), look: r3(look) })),
    oddityStats: { natural: plant.oddities.natural },
    warnings: warningsFrame(plant),
    upkeep: { planned: plant.upkeep.planned, machines: plant.upkeep.machines.map((m) => ({ dirt: r3(m.dirt), wear: r3(m.wear), job: m.job, left: Math.ceil(m.left) })) },
    splice: mm(plant.splice),
    epochMs: s.epochMs,
    machine: plc.machine,
    speed: plant.speed,
    speedTarget: plc.speedTarget,
    beltSpeed: plant.beltSpeed,
    movers: plant.movers.map((m) => ({
      id: m.id,
      s: mm(m.s),
      v: r3(m.v),
      status: m.tag.status,
      parts: m.load ? [...m.load.parts] : [],
      srId: m.load?.srId ?? null,
      mark: m.load?.mark || null,
      laps: m.laps,
      lastLap: m.lastLap === null ? null : Math.round(m.lastLap * 100) / 100,
      ...(m.load?.odd ? { odd: true } : {}),
    })),
    stations,
    feeders: plant.feeders.map((f) => ({ id: f.id, items: f.items.map((it) => mm(it.x)), jam: f.jam, ...(f.items.some((it) => it.odd) ? { odd: oddOnes(f.items) } : {}) })),
    orienter: { phase: plant.orienter.phase, progress: orienterProgress(cfg, plant.orienter) },
    dial: dialFrame(cfg, plant.dial, plant.guards[zone.dial].k > 0),
    alarms: { ...plant.alarms },
    attended: [...plant.attended],
    guards: plant.guards.map((g) => r3(g.k * g.leaf)),
    distribution: { items: plant.distribution.items.map((it) => mm(it.x)), cups: plant.distribution.cups.map((c) => (c.full ? 1 : c.filling > 0 ? 2 : 0)) },
    cartridges: cartridgeFrame(cfg, plant.cartridges),
    tray: {
      odd: [...plant.tray.odd],
      lineOdd: plant.trayLine.trays.map((t) => [...t.odd]),
      topOdd: [...(plant.trayLine.odd.at(-1) ?? [])],
      count: plant.tray.count,
      changing: plant.tray.changing,
      // Trays on the conveyor: [position, pens, state 0 moving, 1 being checked, 2 good, 3 rejected].
      line: plant.trayLine.trays.map((t) => [mm(t.x), t.count, t.phase === 'checking' ? 1 : t.ok === null ? 0 : t.ok ? 2 : 3]),
      stacked: plant.trayLine.stacked,
      waiting: plant.trayLine.waiting,
      stack: plant.tray.stack,
      rejected: plant.trayLine.rejected,
    },
    batch: plc.batch ? { ...plc.batch } : null,
    batchSettings: { size: plc.batchSize, autoNext: plc.autoNext },
    counters: { good: mes.good, rejected: mes.rejected, retests: mes.retests, traysOut: plant.traysOut, bins: { ...plant.bins } },
  };
}
