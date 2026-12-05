import { describe, expect, test } from 'vitest';
import { LINE } from '../sim/config';
import { GUARD_DOORS } from '../sim/guards';
import { places } from '../sim/warnings';
import { CAMERAS } from '../view/cameras';
import type { Chrome } from './chrome';
import { CameraMasks, doorsInView, mounting } from './masks';

describe('camera commissioning data', () => {
  test('the mounting names the seed and whether the feeds show the mount, and stays the same otherwise', () => {
    expect(mounting(7, true)).toBe(mounting(7, true));
    expect(mounting(7, true)).not.toBe(mounting(8, true));
    expect(mounting(7, true)).not.toBe(mounting(7, false));
    expect(mounting(7, true)).toMatch(/^7-r[0-9a-f]{8}$/);
  });

  test("each camera sees the guard door of the station it's aimed at, first or among the first", () => {
    for (const cam of CAMERAS) {
      const doors = doorsInView(LINE, cam);
      const own = GUARD_DOORS[places(LINE).find((p) => p.id === cam.mount.station)!.door].id;
      expect(doors, cam.id).toContain(own);
      expect(doors.length, cam.id).toBeLessThanOrEqual(3);
    }
  });

  test('a mask is made once per mounting, one at a time, and only kept if the mounting held while it was made', async () => {
    let seed = 7;
    const started: string[] = [];
    const finish: (() => void)[] = [];
    const masks = new CameraMasks({
      chrome: {} as Chrome,
      appUrl: 'http://x',
      realism: true,
      seed: () => seed,
      log: () => {},
      render: (id) => {
        started.push(id);
        const at = seed;
        return new Promise((resolve) => finish.push(() => resolve({ png: Buffer.from(`${id}@${at}`), seed })));
      },
    });
    const settle = () => new Promise((r) => setTimeout(r, 0));
    expect(masks.peek('housing')).toBeNull();
    expect(masks.peek('infeed')).toBeNull();
    expect(masks.peek('housing')).toBeNull();
    await settle();
    expect(started).toEqual(['housing']); // one at a time, each once
    finish.shift()!();
    await settle();
    expect(masks.peek('housing')?.toString()).toBe('housing@7');
    expect(started).toEqual(['housing', 'infeed']);
    // The seed changes while infeed is being made: it isn't kept, and a new one is made for the new mounting.
    seed = 8;
    finish.shift()!();
    await settle();
    expect(masks.peek('infeed')).toBeNull();
    expect(masks.peek('housing')).toBeNull();
    await settle();
    expect(started).toEqual(['housing', 'infeed', 'infeed']);
    expect(() => masks.peek('nosuch')).toThrow(/no camera/);
  });
});
