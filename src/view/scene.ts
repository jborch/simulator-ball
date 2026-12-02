// The surroundings of the line, which vary from run to run (the scene seed) so footage for vision
// isn't one fixed moment: hall lighting (day, evening, night, a dim lamp) and the movers' wear and
// colour. Everything is derived from the seed, so every camera page draws the same scene. (The
// people in the hall are in people.ts.)
import * as THREE from 'three';
import type { LineConfig } from '../sim/config';
import type { Frame } from '../sim/protocol';
import type { Lighting } from '../sim/types';
import { BELT_Y } from './build';
import type { Exposure } from './camerafx';
import type { RoomLight } from './environment';
import type { MoverView } from './movers';
import type { Stage } from './stage';

/** Deterministic hash of integers → [0, 1). */
export function hash01(...n: number[]): number {
  let h = 0x9e3779b9;
  for (const x of n) {
    h = Math.imul(h ^ (Math.floor(x) | 0), 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
  }
  return (h >>> 0) / 4294967296;
}

/** Deterministic hash → [-1, 1). */
export const hashSigned = (...n: number[]) => hash01(...n) * 2 - 1;

/**
 * A camera's gain only partly makes up for poor light (as auto-exposure does, within limits): a
 * darker hall still gives a darker, noisier picture.
 */
interface LightPreset {
  hemi: number;
  sky: number;
  sun: number;
  sunColor: number;
  /** Key direction: off the view direction, and above the floor (rad; see Stage.key). */
  keyYaw: number;
  keyElevation: number;
  /** Darkness of the key's shadow where a part touches (it fades with the occluder's height). */
  shadow: number;
  env: number;
  /** The room's light as the reflection/ambient probe sees it. */
  room: RoomLight;
  /** Ceiling lamps over the line (only lit when the hall is dark). */
  lamps: number;
  exposure: Exposure;
}

// Most of the ambient light comes from the room probe (bright strips overhead, darker floor), so
// undersides and the spaces under tables fall off; the hemisphere is only a weak fill.
const PRESETS: Record<Lighting, LightPreset> = {
  day: {
    hemi: 0.05,
    sky: 0xe2eaf1,
    sun: 2.9,
    sunColor: 0xfff3e2,
    keyYaw: 0.7,
    keyElevation: 1.2,
    shadow: 0.85,
    env: 1.0,
    room: { strips: 12, stripColor: 0xfff4e4, room: 1, windows: 1.3, windowColor: 0xd5dee2 },
    lamps: 0,
    exposure: { gain: 1, flicker: 0.012, blur: 0.25 },
  },
  evening: {
    hemi: 0.12,
    sky: 0xffe8d4,
    sun: 1.5,
    sunColor: 0xffd6ad,
    keyYaw: 0.9,
    keyElevation: 1.0,
    shadow: 0.8,
    env: 0.75,
    room: { strips: 6.5, stripColor: 0xffe4c8, room: 0.7, windows: 0.3, windowColor: 0xc9a88a },
    lamps: 1.5,
    exposure: { gain: 1.3, flicker: 0.025, blur: 0.35 },
  },
  night: {
    hemi: 0.08,
    sky: 0xb8c8ff,
    sun: 0.55,
    sunColor: 0xd4e0ff,
    keyYaw: 0.6,
    keyElevation: 1.25,
    shadow: 0.75,
    env: 0.9,
    room: { strips: 3.8, stripColor: 0xdde7ff, room: 0.38, windows: 0.06, windowColor: 0x2a3550 },
    lamps: 4.5,
    exposure: { gain: 2.0, flicker: 0.04, blur: 0.5 },
  },
  dim: {
    hemi: 0.16,
    sky: 0xdfe8ff,
    sun: 0.8,
    sunColor: 0xfff2dd,
    keyYaw: 0.7,
    keyElevation: 1.2,
    shadow: 0.8,
    env: 0.8,
    room: { strips: 3, stripColor: 0xfff0dd, room: 0.4, windows: 0.25, windowColor: 0x9aa7ad },
    lamps: 0,
    exposure: { gain: 1.5, flicker: 0.05, blur: 0.4 },
  },
};

export class SceneView {
  private readonly lamps: THREE.PointLight[] = [];
  private key = '';
  private preset: LightPreset = PRESETS.day;

  constructor(
    cfg: LineConfig,
    private readonly stage: Stage,
    private readonly movers: MoverView[],
  ) {
    // Ceiling lamps along the line (no shadows: cheap), lit in the evening and at night.
    const S = cfg.track.straight;
    for (const x of [-S / 3, 0, S / 3]) {
      for (const y of [-1, 1]) {
        const lamp = new THREE.PointLight(0xffeed9, 0, 6, 2);
        lamp.position.set(x, BELT_Y + 1.6, -y * (cfg.track.radius + 0.6));
        this.lamps.push(lamp);
        stage.scene.add(lamp);
      }
    }
  }

  get exposure(): Exposure {
    return this.preset.exposure;
  }

  update(f: Frame): void {
    const { seed, lighting } = f.scene;
    const key = `${seed}:${lighting}`;
    if (key !== this.key) {
      this.key = key;
      this.applyLighting(seed, lighting);
      this.movers.forEach((m) => m.setWear(seed));
    }
  }

  private applyLighting(seed: number, lighting: Lighting): void {
    const p = PRESETS[lighting];
    // The same preset still differs a little from one installation (seed) to the next.
    const v = (k: number, spread: number) => 1 + hashSigned(seed, 7001, k) * spread;
    this.preset = { ...p, exposure: { ...p.exposure, gain: p.exposure.gain * v(1, 0.1) } };
    const { hemi, sun, stage } = { hemi: this.stage.hemi, sun: this.stage.sun, stage: this.stage };
    (stage.scene.fog as THREE.Fog).color.setHex(
      lighting === 'night' ? 0x2c383c : lighting === 'evening' ? 0x7f8079 : lighting === 'dim' ? 0x6d7573 : 0x8f9795,
    );
    hemi.intensity = p.hemi * v(2, 0.12);
    hemi.color.setHex(p.sky);
    sun.intensity = p.sun * v(3, 0.15);
    sun.color.setHex(p.sunColor);
    sun.shadow.intensity = p.shadow;
    // Each installation's key falls in a slightly different direction.
    stage.key.yaw = p.keyYaw + hashSigned(seed, 7001, 4) * 0.12;
    stage.key.elevation = p.keyElevation + hashSigned(seed, 7001, 6) * 0.05;
    stage.setRoom(p.room);
    stage.scene.environmentIntensity = p.env * v(5, 0.15);
    this.lamps.forEach((l, i) => {
      // Now and then one lamp is out.
      l.intensity = p.lamps > 0 && hash01(seed, 7002, i) > 0.15 ? p.lamps * v(10 + i, 0.2) : 0;
      l.visible = l.intensity > 0;
    });
  }
}
