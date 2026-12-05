// Commissioning data for the VMS about each camera, as an engineer setting up the cameras would
// draw it: which parts of the picture are machine (the camera masks), and which guard doors are in
// view. Both depend only on how the cameras are mounted, which `mounting` names.
//
// A mask is rendered by the server's Chrome through the camera, with the same mount and lens as the
// feed (see src/view/mask.ts), from a minute of the line running; then it's kept for as long as the
// mounting stays the same. The server makes them all, one camera at a time, soon after it starts
// (index.ts), and again for a new mounting when one is asked for.
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import type { LineConfig } from '../sim/config';
import { ENCLOSURE_TOP, GUARD_DOORS } from '../sim/guards';
import { BELT_Y, TABLE } from '../view/build';
import { CAMERAS, type CameraDef, cameraPose } from '../view/cameras';
import type { Chrome } from './chrome';
import { STREAM } from './cameras';

/** Bump when masks come out differently for the same mounting (what counts as machine changes). */
const MASK_VERSION = 1;

/**
 * Names how the cameras hang: their nominal poses and lenses, the scene seed (from which each
 * camera's small mounting differences come; camerafx.ts) and whether the feeds show those at all.
 * The same name, the same pictures framed the same way and the same masks.
 */
export function mounting(seed: number, realism: boolean): string {
  const h = createHash('sha256').update(JSON.stringify({ cameras: CAMERAS, realism, mask: MASK_VERSION })).digest('hex').slice(0, 8);
  return `${seed}-${realism ? 'r' : 'p'}${h}`;
}

/**
 * The guard doors camera `cam` sees part of (with its nominal pose; the machines in front aren't
 * taken into account), nearest the middle of the picture first.
 */
export function doorsInView(cfg: LineConfig, cam: CameraDef): string[] {
  const { position, target, fov } = cameraPose(cfg, cam);
  const camera = new THREE.PerspectiveCamera(fov, STREAM.width / STREAM.height, 0.05, 50);
  camera.position.copy(position);
  camera.lookAt(target);
  camera.updateMatrixWorld();
  const deck = BELT_Y + TABLE;
  const seen: { id: string; off: number }[] = [];
  for (const d of GUARD_DOORS) {
    let best = Infinity;
    for (let i = 0; i <= 8; i++)
      for (let j = 0; j <= 4; j++) {
        const p = new THREE.Vector3(d.x - d.w / 2 + (d.w * i) / 8, deck + ((ENCLOSURE_TOP - deck) * j) / 4, -d.y).project(camera);
        if (p.z < -1 || p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1) continue;
        best = Math.min(best, Math.abs(p.x));
      }
    if (best < Infinity) seen.push({ id: d.id, off: best });
  }
  return seen.sort((a, b) => a.off - b.off).map((s) => s.id);
}

export interface CameraMasksOptions {
  chrome: Chrome;
  /** Where Chrome loads the app, e.g. http://127.0.0.1:3000 */
  appUrl: string;
  /** Whether the feeds have camera realism on (the mount and lens the masks must match). */
  realism: boolean;
  /** The current scene seed: with `realism`, the mounting (see `mounting`). */
  seed: () => number;
  log: (msg: string) => void;
  /** Renders one (for tests). Default: in Chrome. */
  render?: (id: string) => Promise<{ png: Buffer; seed: number }>;
  /** Default 300 frames at 5 a second, and at most 5 minutes for each. */
  frames?: number;
  fps?: number;
  timeoutMs?: number;
}

/** A mask, ready or being made. */
type Entry = { png: Buffer } | { pending: Promise<void> };

export class CameraMasks {
  private readonly made = new Map<string, Entry>();
  /** One render at a time, so the GPU the feeds need isn't crowded. */
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly opts: CameraMasksOptions) {}

  private mounting(): string {
    return mounting(this.opts.seed(), this.opts.realism);
  }

  /**
   * Camera `id`'s mask as a PNG (white where the picture shows no machine), if it's ready for the
   * current mounting. If not, null, and it's being made (or will be, after those before it).
   */
  peek(id: string): Buffer | null {
    if (!CAMERAS.some((c) => c.id === id)) throw new Error(`no camera ${id}`);
    const key = `${this.mounting()}/${id}`;
    const entry = this.made.get(key);
    if (entry && 'png' in entry) return entry.png;
    if (!entry && !this.stopped) {
      const pending = (this.queue = this.queue.then(() => this.make(key, id)));
      this.made.set(key, { pending });
    }
    return null;
  }

  /** Starts making every camera's mask for the current mounting, one after the other. */
  prepare(): void {
    for (const c of CAMERAS) this.peek(c.id);
  }

  stop(): void {
    this.stopped = true;
  }

  private async make(key: string, id: string): Promise<void> {
    try {
      if (this.stopped) throw new Error('stopped');
      // The mounting may have changed while it waited its turn: then this one isn't needed.
      if (!key.startsWith(`${this.mounting()}/`)) throw new Error('the mounting changed before it was made');
      const { png, seed } = await (this.opts.render ?? ((x: string) => this.render(x)))(id);
      const made = `${mounting(seed, this.opts.realism)}/${id}`;
      if (made !== key) throw new Error('the mounting changed while it was made');
      this.made.set(key, { png });
    } catch (err) {
      // Forgotten, so the next request starts it again.
      this.made.delete(key);
      if (!this.stopped) this.opts.log(`mask ${id}: not made: ${(err as Error).message}`);
    }
  }

  private async render(id: string): Promise<{ png: Buffer; seed: number }> {
    const { frames = 300, fps = 5, timeoutMs = 300_000 } = this.opts;
    const started = Date.now();
    const browser = await this.opts.chrome.get();
    const page = await browser.newPage();
    let fail: (err: Error) => void = () => {};
    const failed = new Promise<never>((_, reject) => (fail = reject));
    const onGone = () => fail(new Error('the browser exited'));
    browser.on('disconnected', onGone);
    const timer = setTimeout(() => fail(new Error(`not done after ${timeoutMs / 1000} s (it only collects while the line runs)`)), timeoutMs);
    try {
      page.on('error', (err) => fail(new Error(`page crashed: ${err.message}`)));
      page.on('close', () => fail(new Error('page closed')));
      page.on('pageerror', (err) => this.opts.log(`mask ${id}: page error: ${err instanceof Error ? err.message : String(err)}`));
      let done: (m: { png: Buffer; seed: number }) => void = () => {};
      const result = new Promise<{ png: Buffer; seed: number }>((resolve) => (done = resolve));
      await Promise.race([
        (async () => {
          await page.setViewport({ width: STREAM.width, height: STREAM.height, deviceScaleFactor: 1 });
          await page.exposeFunction('__cameraMask', (base64: string, seed: number) => done({ png: Buffer.from(base64, 'base64'), seed }));
          const query = new URLSearchParams({ capture: '1', cam: id, fx: this.opts.realism ? '1' : '0', mask: '1', fps: String(fps), frames: String(frames) });
          await page.goto(`${this.opts.appUrl}/?${query}`, { waitUntil: 'load', timeout: 30_000 });
        })(),
        failed,
      ]);
      const mask = await Promise.race([result, failed]);
      this.opts.log(`mask ${id}: made in ${Math.round((Date.now() - started) / 1000)} s`);
      return mask;
    } finally {
      clearTimeout(timer);
      browser.off('disconnected', onGone);
      failed.catch(() => {});
      await page.close().catch(() => {});
    }
  }
}
