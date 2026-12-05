// Draws what looks odd but leads to nothing (src/sim/oddities.ts): tools and cloths left lying on the
// decks, tape round a gantry's leg and hand prints on the guard doors. (Housings of another shade are drawn
// where housings are: `showShade`.) And the dirt that gathers on the machines' decks until they are cleaned
// (src/sim/upkeep.ts).
import * as THREE from 'three';
import { cells } from '../sim/cells';
import type { LineConfig } from '../sim/config';
import { SPOTS } from '../sim/oddities';
import type { Frame, OddityFrame } from '../sim/protocol';
import { pose } from '../sim/track';
import { BELT_Y, TABLE, local, mat, v3 } from './build';
import { type EnclosureView, PANEL_TOP } from './enclosure';
import { batch, block, finish, round } from './hardware';
import type { StationView } from './station';
import { shows } from './views';

const DECK = BELT_Y + TABLE;

/** Deterministic noise 0..1, so every viewer sees the same. */
const scatter = (i: number, k: number) => (((Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1) + 1) % 1;

function canvas(w: number, h: number, paint: (c: CanvasRenderingContext2D) => void): THREE.Texture {
  // (No DOM in unit tests.)
  if (typeof document === 'undefined') return new THREE.Texture();
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  paint(el.getContext('2d')!);
  const tex = new THREE.CanvasTexture(el);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// ---- Things left behind ------------------------------------------------------------------------

const HANDLES = [0xd8a11d, 0xb3372b, 0x2a6a9e].map((c) => mat(c, { roughness: 0.45, metalness: 0 }));

/** A screwdriver, a ring spanner or a set of hex keys, lying along x. */
function tool(look: number): THREE.Group {
  const g = new THREE.Group();
  const grip = HANDLES[Math.floor(look * 97) % HANDLES.length];
  const kind = Math.floor(look * 3);
  if (kind === 0) {
    round(g, -0.045, 0.013, 0, 0.013, 0.09, grip, 12).rotation.z = Math.PI / 2;
    round(g, 0.004, 0.013, 0, 0.0085, 0.012, finish.graphite, 12).rotation.z = Math.PI / 2;
    round(g, 0.062, 0.013, 0, 0.0032, 0.11, finish.zinc, 10).rotation.z = Math.PI / 2;
  } else if (kind === 1) {
    block(g, 0, 0.004, 0, 0.14, 0.007, 0.013, finish.zinc);
    for (const s of [-1, 1]) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(s < 0 ? 0.0105 : 0.013, 0.0042, 8, 20).rotateX(Math.PI / 2), finish.zinc);
      ring.position.set(s * 0.078, 0.0045, 0);
      ring.castShadow = true;
      g.add(ring);
    }
  } else {
    block(g, 0, 0.011, 0, 0.1, 0.02, 0.026, grip);
    for (let i = 0; i < 4; i++) {
      const key = round(g, 0.07 - i * 0.006, 0.006 + i * 0.004, -0.009 + i * 0.006, 0.0016 + i * 0.0004, 0.07, finish.zinc, 6);
      key.rotation.z = Math.PI / 2;
      key.rotation.y = i * 0.12;
    }
  }
  return g;
}

const CLOTH = [mat(0x4c7ea8, { roughness: 0.95, metalness: 0, side: THREE.DoubleSide }), mat(0xdcdcd2, { roughness: 0.95, metalness: 0, side: THREE.DoubleSide }), mat(0xd0b25a, { roughness: 0.95, metalness: 0, side: THREE.DoubleSide })];

/** A cleaning cloth, dropped in folds. */
export function cloth(look: number, size = 0.17): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(size, size * 0.8, 22, 18).rotateX(-Math.PI / 2);
  const p = geo.getAttribute('position');
  const ph = look * 40;
  for (let i = 0; i < p.count; i++) {
    const [x, z] = [p.getX(i) / size, p.getZ(i) / size];
    const fold = Math.sin(x * 11 + Math.sin(z * 7 + ph) * 1.6 + ph) * 0.5 + Math.sin(z * 13 + x * 5 + ph * 2) * 0.3 + 0.8;
    const rim = Math.max(0, 1 - Math.max(Math.abs(x), Math.abs(z) * 1.25) * 2) ** 0.35;
    p.setXYZ(i, p.getX(i) * (0.82 + 0.14 * Math.sin(z * 9 + ph)), 0.002 + size * 0.11 * fold * rim, p.getZ(i) * (0.85 + 0.12 * Math.sin(x * 8 + ph * 1.7)));
  }
  geo.computeVertexNormals();
  const m = new THREE.Mesh(geo, CLOTH[Math.floor(look * 53) % CLOTH.length]);
  m.castShadow = m.receiveShadow = true;
  return m;
}

const TAPES = [0xe3c21c, 0xc8322a, 0x2d64b3, 0x2f8a4a].map((c) => mat(c, { roughness: 0.5, metalness: 0 }));

let print: THREE.MeshStandardMaterial | null = null;
/** A greasy hand print, half wiped off by the hand sliding down. */
function handPrint(): THREE.MeshStandardMaterial {
  if (print) return print;
  const map = canvas(256, 256, (c) => {
    c.filter = 'blur(5px)';
    const dab = (x: number, y: number, rx: number, ry: number, turn: number, a: number) => {
      c.fillStyle = `rgba(255,255,255,${a})`;
      c.beginPath();
      c.ellipse(x, y, rx, ry, turn, 0, Math.PI * 2);
      c.fill();
    };
    [[70, 62, -0.2], [104, 42, -0.05], [138, 44, 0.08], [170, 66, 0.25]].forEach(([x, y, turn], i) => {
      dab(x, y, 11, 19, turn, 0.75);
      dab(x + (118 - x) * 0.18, y + 38, 9, 16, turn, 0.4 + 0.08 * i);
    });
    dab(122, 136, 46, 36, 0.1, 0.55);
    dab(196, 138, 11, 24, 0.9, 0.5);
    for (let i = 0; i < 44; i++) {
      c.strokeStyle = `rgba(255,255,255,${0.1 + 0.25 * scatter(i, 1)})`;
      c.lineWidth = 2 + 6 * scatter(i, 2);
      const x = 62 + 120 * scatter(i, 3);
      c.beginPath();
      c.moveTo(x, 70 + 80 * scatter(i, 4));
      c.quadraticCurveTo(x + 10, 190, x + 30 + 16 * scatter(i, 5), 205 + 42 * scatter(i, 6));
      c.stroke();
    }
  });
  print = new THREE.MeshStandardMaterial({ map, color: 0xe8ecec, roughness: 0.9, metalness: 0, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide });
  return print;
}

// ---- Dirt --------------------------------------------------------------------------------------

let film: THREE.Texture | null = null;
/** Dust lying in patches. */
function dustMap(): THREE.Texture {
  film ??= canvas(512, 512, (c) => {
    for (let i = 0; i < 240; i++) {
      const r = 12 + 70 * scatter(i, 1) ** 2;
      const [x, y] = [512 * scatter(i, 2), 512 * scatter(i, 3)];
      const g = c.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, `rgba(255,255,255,${0.08 + 0.16 * scatter(i, 4)})`);
      g.addColorStop(1, 'rgba(255,255,255,0)');
      c.fillStyle = g;
      c.fillRect(x - r, y - r, 2 * r, 2 * r);
    }
    for (let i = 0; i < 2600; i++) {
      c.fillStyle = `rgba(255,255,255,${0.15 + 0.5 * scatter(i, 6)})`;
      c.fillRect(512 * scatter(i, 7), 512 * scatter(i, 8), 1 + 1.6 * scatter(i, 9), 1 + 1.2 * scatter(i, 5));
    }
  });
  return film;
}

/** The dust and crumbs on one machine's deck. */
class Dirt {
  private readonly crumbs: THREE.InstancedMesh;
  private readonly dust: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  private static readonly N = 420;

  constructor(parent: THREE.Object3D, cell: (typeof cells)[number], k: number) {
    this.dust = new THREE.Mesh(
      new THREE.PlaneGeometry(cell.w - 0.06, cell.d - 0.06).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ map: dustMap(), color: 0xd6cfbd, roughness: 1, metalness: 0, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3 }),
    );
    this.dust.position.set(cell.x, DECK + 0.0014, cell.z);
    this.dust.receiveShadow = true;
    this.crumbs = new THREE.InstancedMesh(new THREE.TetrahedronGeometry(0.0028), mat(0xffffff, { roughness: 0.6, metalness: 0 }), Dirt.N);
    this.crumbs.frustumCulled = false;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const tone = new THREE.Color();
    for (let i = 0; i < Dirt.N; i++) {
      const n = i + k * 1000;
      // Most of it gathers along the belt, in the middle of the line.
      const u = scatter(n, 1) - 0.5;
      const v = scatter(n, 2) ** 1.5;
      const inner = cell.z - Math.sign(cell.z) * (cell.d / 2 - 0.04);
      q.setFromEuler(new THREE.Euler(scatter(n, 3) * 3, scatter(n, 4) * 6, scatter(n, 5) * 3));
      m.compose(new THREE.Vector3(cell.x + u * (cell.w - 0.08), DECK + 0.0016, inner + Math.sign(cell.z) * v * (cell.d - 0.1)), q, new THREE.Vector3(1 + scatter(n, 6) * 1.6, 0.6, 0.6 + scatter(n, 7) * 0.9));
      this.crumbs.setMatrixAt(i, m);
      const s = scatter(n, 8);
      this.crumbs.setColorAt(i, tone.setHex(s < 0.6 ? 0xe4e6e1 : s < 0.8 ? 0x2f86b5 : 0x4a4d4c));
    }
    parent.add(this.dust, this.crumbs);
  }

  update(k: number): void {
    this.dust.visible = k > 0.02;
    this.dust.material.opacity = 0.75 * k;
    this.crumbs.count = Math.round(Dirt.N * k ** 1.3);
  }
}

// ------------------------------------------------------------------------------------------------

export class OdditiesView {
  readonly group = new THREE.Group();
  private readonly items = new Map<number, THREE.Object3D>();
  private readonly dirt: Dirt[];

  constructor(
    private readonly cfg: LineConfig,
    private readonly enclosure: EnclosureView,
    private readonly stations: StationView[],
  ) {
    this.dirt = cells.map((c, i) => new Dirt(this.group, c, i));
  }

  update(f: Frame): void {
    f.upkeep.machines.forEach((m, i) => this.dirt[i]?.update(m.dirt));
    for (const x of f.oddities) {
      if (x.kind === 'lot' || this.items.has(x.id)) continue;
      const obj = this.make(x);
      if (!obj) continue;
      // Comes and goes, wherever it is put: never part of a camera mask (mask.ts).
      obj.userData.maskTransient = true;
      shows(obj, `oddity:${x.id}`);
      this.items.set(x.id, obj);
    }
    for (const [id, obj] of this.items) {
      if (f.oddities.some((x) => x.id === id)) continue;
      obj.removeFromParent();
      // (Cloths, tools and tape have geometry of their own; the materials are shared.)
      obj.traverse((o) => (o as THREE.Mesh).geometry?.dispose());
      this.items.delete(id);
    }
  }

  private make(x: OddityFrame): THREE.Object3D | null {
    if (x.kind === 'smudge') {
      const pane = this.enclosure.leaf(x.door, x.leaf);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), handPrint());
      // On the glass, just above the steel: where a hand pushes the leaf open or shut.
      m.position.set((x.look - 0.5) * pane.width * 0.6, PANEL_TOP - pane.group.position.y + 0.12 + 0.12 * ((x.look * 7) % 1), 0);
      m.rotation.z = (((x.look * 13) % 1) - 0.5) * 1.1;
      m.renderOrder = 1;
      pane.group.add(m);
      return m;
    }
    if (x.kind === 'tape') {
      const station = this.stations.find((s) => s.def.id === x.station);
      const leg = station?.robot?.leg;
      if (!station || !leg) return null;
      const g = new THREE.Group();
      const tape = TAPES[Math.floor(x.look * 41) % TAPES.length];
      const y = leg.foot + (leg.top - leg.foot) * (0.45 + 0.35 * x.look);
      // Round a profile leg; on the front of a press column.
      const strip = leg.round ? block(g, leg.x, y, leg.z - 0.0205, leg.width + 0.003, 0.024, 0.044, tape) : block(g, leg.x, y, leg.z + 0.0006, leg.width * 0.92, 0.022, 0.001, tape);
      strip.rotation.z = leg.round ? 0 : 0.06;
      // The loose end sticks out.
      const end = block(g, leg.x + leg.width * 0.4, y - 0.004, leg.z + 0.006, 0.02, 0.023, 0.0008, tape);
      end.rotation.set(0, -0.7, 0.1);
      station.group.add(g);
      return g;
    }
    const spot = SPOTS[x.spot ?? -1];
    if (!spot) return null;
    const g = new THREE.Group();
    const p = pose(this.cfg.track, this.cfg.stations.find((s) => s.id === spot.station)!.s);
    g.position.copy(v3(p.x, p.y, BELT_Y));
    g.rotation.y = p.heading;
    const thing = new THREE.Group();
    thing.position.copy(local(spot.a, TABLE + 0.001, spot.r));
    thing.rotation.y = (((x.look * 17) % 1) - 0.5) * 1.6;
    if (x.kind === 'tool') {
      const t = tool(x.look);
      batch(t);
      thing.add(t);
    } else thing.add(cloth(x.look));
    g.add(thing);
    this.group.add(g);
    return g;
  }
}
