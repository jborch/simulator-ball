import { describe, expect, test } from 'vitest';
import { LineHost } from './host';

describe('hall clock', () => {
  test('catches up after the computer has slept, and ignores small differences', () => {
    const host = new LineHost({ seed: 1 });
    const { epochMs, plant, scene } = host.sim.state;
    const zone = scene.localOffsetMs;
    const at = (ms: number) => new Date(epochMs + plant.t * 1000 + ms);
    host.syncClock(at(500));
    expect(scene.localOffsetMs).toBe(zone);
    // Eight hours on (skipped by the sim), the next shift is at work.
    const before = scene.shift;
    const later = at(8 * 3600_000);
    host.syncClock(later);
    host.sim.advance(0.1);
    expect(scene.shift).not.toBe(before);
    const h = later.getHours();
    expect(scene.shift).toBe(h >= 6 && h < 14 ? 'day' : h >= 14 && h < 22 ? 'evening' : 'night');
    host.stop();
  });
});
