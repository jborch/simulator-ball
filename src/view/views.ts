// Where each visible incident and oddity shows in a camera's picture (`views=1` on a capture page):
// its box, through the camera's own mount and lens, and how much of it isn't hidden behind
// something. For the incident log (INCIDENT_LOG), which the VMS scores its detectors against
// afterwards; never for the VMS to decide anything by, like the rest of that log.
//
// What shows an incident is tagged where it's drawn, with `shows(object, key)`: a robot's loose hose
// `looseHose:<robot>`, a mover `mover:<id>`, a loose pen `incident:<id>`, an oddity `oddity:<id>`
// (see `viewKey`). Every couple of seconds the page renders two small pictures through the camera
// for each one in view: the tagged objects alone, and the tagged objects with everything else in
// front of them black. The first gives the box and the size, the second what of it is seen.
import * as THREE from 'three';
import type { IncidentFrame, OddityFrame } from '../sim/protocol';

/** Marks `object` (and what hangs from it) as showing the incident or oddity `key`. */
export function shows(object: THREE.Object3D, key: string): void {
  object.userData.shows = key;
}

/** Incidents that move with a mover: the mover shows them. */
const ON_MOVER = new Set(['tiltedPen', 'missingSpring', 'emptyMover', 'dragging']);

/** The key of what shows an incident (null: nothing does, e.g. a jam, which can't be seen). */
export function viewKey(x: IncidentFrame): string | null {
  if (x.kind === 'jam') return null;
  if (x.kind === 'loosePen' || x.kind === 'droppedPart') return `incident:${x.id}`;
  if (ON_MOVER.has(x.kind)) return x.moverId === undefined ? null : `mover:${x.moverId}`;
  return x.target ? `${x.kind}:${x.target}` : null;
}

/** Whether it goes round with the movers (its box changes all the time). */
export const moves = (x: IncidentFrame): boolean => ON_MOVER.has(x.kind) || x.kind === 'loosePen' || x.kind === 'droppedPart';

export interface ViewReport {
  /** `incident-<id>` or `oddity-<id>`. */
  ref: string;
  kind: string;
  station: string;
  moves: boolean;
  /** Fractions of the picture from the top left: x, y, width, height. Null: not in view. */
  box: [number, number, number, number] | null;
  /** How much of it isn't hidden behind something, 0..1. */
  visible: number;
}

const W = 320;
const H = 180;
/** Fewer pixels than this of it in the small picture: not in view (about 0.03 % of the frame). */
const MIN_PIXELS = 3;

const WHITE = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, fog: false });
const BLACK = new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide, fog: false });

/** Clear and see-through materials: glass, the roof, contact shadows, glows. They hide nothing. */
function seeThrough(m: THREE.Material): boolean {
  const p = m as THREE.MeshPhysicalMaterial;
  return m.transparent || m.opacity < 1 || (p.transmission ?? 0) > 0 || !m.colorWrite;
}

const drawn = (o: THREE.Object3D) => (o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite;

export class IncidentViews {
  private readonly target = new THREE.WebGLRenderTarget(W, H, { depthBuffer: true });
  private readonly pixels = new Uint8Array(W * H * 4);
  private readonly frustum = new THREE.Frustum();
  private readonly viewProj = new THREE.Matrix4();
  private readonly bounds = new THREE.Box3();

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
  ) {}

  /** Where the last call left off: each call measures the next `budget` of them, round and round. */
  private turn = 0;

  /**
   * Looks for the next `budget` of them through `camera` (posed as the feed's camera is, before its
   * lens), so a call costs at most that many pairs of small renders, however many there are. `lens`
   * maps a point of the undistorted picture (fractions) to where the feed shows it.
   */
  measure(camera: THREE.Camera, incidents: readonly IncidentFrame[], oddities: readonly OddityFrame[], lens: (x: number, y: number) => [number, number], budget = 1): ViewReport[] {
    const wanted = new Map<string, Omit<ViewReport, 'box' | 'visible'>>();
    for (const x of incidents) {
      const key = viewKey(x);
      if (key) wanted.set(key, { ref: `incident-${x.id}`, kind: x.kind, station: x.station, moves: moves(x) });
    }
    for (const x of oddities) if (x.kind !== 'lot') wanted.set(`oddity:${x.id}`, { ref: `oddity-${x.id}`, kind: x.kind, station: x.station, moves: false });
    if (!wanted.size) return [];
    const all = [...wanted.keys()];
    const now = new Set<string>();
    for (let i = 0; i < Math.min(budget, all.length); i++) now.add(all[(this.turn + i) % all.length]);
    this.turn = (this.turn + budget) % Math.max(1, all.length);
    // Parents (a mover, a door leaf) may have moved since the last render.
    this.scene.updateMatrixWorld();

    // What shows each, as it is drawn now (only what is visible: a loose hose that hasn't come loose yet isn't there).
    const objects = new Map<string, THREE.Object3D[]>();
    this.scene.traverseVisible((o) => {
      const key = o.userData.shows as string | undefined;
      if (key && now.has(key)) objects.set(key, [...(objects.get(key) ?? []), o]);
    });

    const out: ViewReport[] = [];
    for (const key of now) {
      const about = wanted.get(key)!;
      const shown = objects.get(key);
      const seen = shown ? this.look(camera, shown) : null;
      if (!seen) {
        out.push({ ...about, box: null, visible: 0 });
        continue;
      }
      // The box through the lens: its corners and the middles of its sides, mapped.
      const [x0, y0, x1, y1] = seen.box;
      const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1], [(x0 + x1) / 2, y0], [(x0 + x1) / 2, y1], [x0, (y0 + y1) / 2], [x1, (y0 + y1) / 2]].map(([x, y]) => lens(x, y));
      const clip = (v: number) => Math.min(1, Math.max(0, v));
      const lx0 = clip(Math.min(...pts.map((p) => p[0]))), lx1 = clip(Math.max(...pts.map((p) => p[0])));
      const ly0 = clip(Math.min(...pts.map((p) => p[1]))), ly1 = clip(Math.max(...pts.map((p) => p[1])));
      const r = (v: number) => Math.round(v * 1000) / 1000;
      // All of it hidden, or only a sliver left at the edge after the lens: not in view.
      if (seen.visible <= 0 || r(lx1 - lx0) <= 0 || r(ly1 - ly0) <= 0) {
        out.push({ ...about, box: null, visible: 0 });
        continue;
      }
      out.push({ ...about, box: [r(lx0), r(ly0), r(lx1 - lx0), r(ly1 - ly0)], visible: r(seen.visible) });
    }
    return out;
  }

  /** The box (fractions, undistorted) of `shown` in the camera's view, and how much of it is seen; null if none of it is in view. */
  private look(camera: THREE.Camera, shown: THREE.Object3D[]): { box: [number, number, number, number]; visible: number } | null {
    // Not near the camera's view at all: no need to draw it. (Instanced ones, like the debris, may
    // lie elsewhere than their geometry's bounds say: always drawn.)
    camera.updateMatrixWorld();
    this.frustum.setFromProjectionMatrix(this.viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const near = (o: THREE.Object3D) => {
      let unbounded = false;
      o.traverse((c) => (unbounded ||= (c as THREE.InstancedMesh).isInstancedMesh === true));
      return unbounded || (!this.bounds.setFromObject(o).isEmpty() && this.frustum.intersectsBox(this.bounds));
    };
    if (!shown.some(near)) return null;
    const mine = new Set<THREE.Object3D>();
    for (const o of shown) o.traverse((c) => mine.add(c));
    const alone = this.draw(camera, mine, false);
    if (!alone) return null;
    const among = this.draw(camera, mine, true);
    return { box: alone.box, visible: Math.min(1, (among?.count ?? 0) / alone.count) };
  }

  /**
   * Renders the scene small, `mine` white on black, and counts the white pixels. `among`: with
   * everything else there in black (but for what can be seen through), else `mine` alone.
   */
  private draw(camera: THREE.Camera, mine: Set<THREE.Object3D>, among: boolean): { count: number; box: [number, number, number, number] } | null {
    const saved: { o: THREE.Object3D; material: THREE.Material | THREE.Material[]; visible: boolean }[] = [];
    const { background, fog } = this.scene;
    const { renderer } = this;
    const before = { target: renderer.getRenderTarget(), shadows: renderer.shadowMap.autoUpdate, toneMapping: renderer.toneMapping, clear: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha() };
    try {
      this.scene.background = null;
      this.scene.fog = null;
      this.scene.traverse((o) => {
        if (!drawn(o)) return;
        const mesh = o as THREE.Mesh;
        saved.push({ o, material: mesh.material, visible: o.visible });
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const m = mine.has(o) ? WHITE : !among || (o as THREE.Sprite).isSprite || materials.some((x) => x && seeThrough(x)) ? null : BLACK;
        if (m) mesh.material = m;
        else o.visible = false;
      });
      renderer.shadowMap.autoUpdate = false;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.setRenderTarget(this.target);
      renderer.setClearColor(0x000000, 1);
      renderer.clear();
      renderer.render(this.scene, camera);
      renderer.readRenderTargetPixels(this.target, 0, 0, W, H, this.pixels);
    } finally {
      for (const { o, material, visible } of saved) {
        (o as THREE.Mesh).material = material;
        o.visible = visible;
      }
      Object.assign(this.scene, { background, fog });
      renderer.setRenderTarget(before.target);
      renderer.shadowMap.autoUpdate = before.shadows;
      renderer.toneMapping = before.toneMapping;
      renderer.setClearColor(before.clear, before.alpha);
    }
    let count = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        if (this.pixels[(y * W + x) * 4] < 128) continue;
        count++;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    if (count < MIN_PIXELS) return null;
    // Rows come bottom first from WebGL; the box is from the top.
    return { count, box: [x0 / W, 1 - (y1 + 1) / H, (x1 + 1) / W, 1 - y0 / H] };
  }
}
