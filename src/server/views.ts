// Where each visible incident and oddity shows in each camera's picture, for the incident log
// (INCIDENT_LOG): the camera pages measure it every couple of seconds (src/view/views.ts), and this
// writes a `view` line when that changes enough to matter. For scoring the VMS's detectors
// afterwards; ground truth, like the rest of that log.

/** What a camera page reports of one incident or oddity (src/view/views.ts ViewReport). */
export interface ViewReport {
  ref: string;
  kind: string;
  station: string;
  moves: boolean;
  box: [number, number, number, number] | null;
  visible: number;
}

export interface CameraView {
  /** Fractions of the 1280×720 picture from the top left, through the lens: x, y, width, height. */
  box: [number, number, number, number];
  /** How much of it isn't hidden behind something, 0..1. */
  visible: number;
}

/** A `view` line of the incident log: where it shows now in every camera that sees it. */
export interface ViewRecord {
  event: 'view';
  time: string;
  /** As in the incident's (or with `harmless`, the oddity's) other lines. */
  id: number;
  harmless?: true;
  kind: string;
  station: string;
  views: Record<string, CameraView>;
}

/** A box edge that has moved this far (fraction of the picture), or this much more or less of it seen, is worth a line. */
const MOVED = 0.03;
const SEEN = 0.2;
/** Something that goes round with the movers gets a line per camera at most this often (ms), but always when it comes into view. */
const MOVING_EVERY_MS = 30_000;
/** Forgotten when no camera has reported it for this long (ms): it has ended. */
const FORGET_MS = 60_000;
/** A camera that hasn't reported it for this long (ms; its feed has stalled) is left out of its lines. */
const STALE_MS = 10_000;

interface Tracked {
  about: Omit<ViewRecord, 'event' | 'time' | 'views'>;
  moves: boolean;
  /** What was last written per camera, and when (ms); and when that camera last reported it. */
  logged: Map<string, { view: CameraView | null; at: number; heard: number }>;
  heard: number;
}

export class ViewLog {
  private readonly tracked = new Map<string, Tracked>();

  constructor(private readonly write: (record: ViewRecord) => void) {}

  /** Takes in what camera `camera` saw at `time` (ISO 8601). */
  report(camera: string, time: string, views: readonly ViewReport[]): void {
    const now = Date.parse(time);
    if (!Number.isFinite(now)) return;
    for (const v of views) {
      const [, type, num] = /^(incident|oddity)-([1-9]\d{0,9})$/.exec(v.ref) ?? [];
      if (!type) continue;
      const id = Number(num);
      let x = this.tracked.get(v.ref);
      if (!x) {
        x = { about: { id, ...(type === 'oddity' ? { harmless: true as const } : {}), kind: v.kind, station: v.station }, moves: v.moves, logged: new Map(), heard: now };
        this.tracked.set(v.ref, x);
      }
      x.heard = now;
      const view = v.box ? { box: v.box, visible: v.visible } : null;
      const last = x.logged.get(camera);
      if (last) last.heard = now;
      if (!this.worth(x, last, view, now)) continue;
      x.logged.set(camera, { view, at: now, heard: now });
      const all: Record<string, CameraView> = {};
      for (const [cam, l] of x.logged) if (l.view && now - l.heard <= STALE_MS) all[cam] = l.view;
      this.write({ event: 'view', time, ...x.about, views: all });
    }
    for (const [ref, x] of this.tracked) if (now - x.heard > FORGET_MS) this.tracked.delete(ref);
  }

  private worth(x: Tracked, last: { view: CameraView | null; at: number } | undefined, view: CameraView | null, now: number): boolean {
    // Nothing to say of one a camera has never seen.
    if (!last) return view !== null;
    if (!last.view || !view) return !!last.view !== !!view;
    if (x.moves) return now - last.at >= MOVING_EVERY_MS;
    const edges = ([x0, y0, w, h]: CameraView['box']) => [x0, y0, x0 + w, y0 + h];
    const was = edges(last.view.box);
    const moved = edges(view.box).some((e, i) => Math.abs(e - was[i]) > MOVED);
    return moved || Math.abs(last.view.visible - view.visible) > SEEN;
  }
}
