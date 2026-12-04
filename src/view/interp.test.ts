import { describe, expect, test } from 'vitest';
import type { Frame } from '../sim/protocol';
import { FrameBuffer } from './interp';

const frame = (t: number, s: number): Frame => ({
  t,
  scene: { seed: 1, lighting: 'day', lightingMode: 'day', shift: 'day', shiftMode: 'day', localOffsetMs: 0 },
  people: [],
  door: 0,
  cart: null,
  incidents: [], oddities: [], oddityStats: { natural: true }, warnings: { lamps: [], list: [], count: { fixed: 0, nothingFound: 0, stopped: 0, cancelled: 0 } }, upkeep: { planned: true, machines: [] },
  incidentStats: { stops: 0, averted: 0, natural: true },
  splice: 0,
  epochMs: 0,
  machine: 'Execute',
  speed: 1,
  speedTarget: 1,
  beltSpeed: 0.25,
  movers: [{ id: 1, s, v: 0.25, status: 'empty', parts: [], srId: null, mark: null, laps: 0, lastLap: null }],
  stations: [],
  feeders: [],
    orienter: { phase: 'idle', progress: 0 },
    distribution: { items: [], cups: [] },
    dial: { odd: [], slots: [], labels: [], turn: 0, roll: 0, active: { load: false, label: false, inspect: false, eject: false } },
    alarms: { dialJam: 0, labelRoll: 0, orienter: 0, destacker: 0, trayJam: 0, belt: 0 },
  attended: [],
  guards: [],
  cartridges: { used: 0, changing: 0, robot: { a: 0, r: 0, z: 0, phase: 'idle', holding: null, label: null }, collets: [] },
  tray: { odd: [], lineOdd: [], topOdd: [], count: 0, changing: 0, line: [], stacked: 0, waiting: 0, rejected: 0, stack: 0 },
  batch: null,
  batchSettings: { size: 300, autoNext: true },
  counters: { good: 0, rejected: 0, retests: 0, traysOut: 0, bins: {} },
});

describe('FrameBuffer', () => {
  test('renders delay seconds behind the newest frame and interpolates', () => {
    const fb = new FrameBuffer(10, 0.1);
    fb.push(frame(1.0, 1.0), 100);
    fb.push(frame(1.1, 1.5), 100.1);
    const s = fb.sample(100.15)!;
    expect(s.t).toBeCloseTo(1.05);
    expect(fb.moverS(s, 0)).toBeCloseTo(1.25);
  });

  test('interpolates across the loop wrap', () => {
    const fb = new FrameBuffer(10, 0);
    fb.push(frame(0, 9.9), 0);
    fb.push(frame(1, 0.1), 1);
    expect(fb.moverS(fb.sample(0.5)!, 0)).toBeCloseTo(0);
  });

  test('holds the last frame instead of extrapolating', () => {
    const fb = new FrameBuffer(10, 0);
    fb.push(frame(0, 1), 0);
    fb.push(frame(1, 2), 1);
    expect(fb.moverS(fb.sample(5)!, 0)).toBe(2);
  });
});
