// Where the operators are when nothing calls: the swivel chairs with a desk of computers behind them,
// and the test bench at the end wall; the cart they put the finished trays on; and the rack with the kits for
// cleaning and servicing the machines (positions from src/sim/floor.ts).
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { LINE } from '../sim/config';
import { BENCH, CHAIRS, DESK, KITS, RACK, SIT } from '../sim/floor';
import type { Frame, PersonFrame } from '../sim/protocol';
import type { Job } from '../sim/upkeep';
import { lerp, mat } from './build';
import { backdrop } from './contact';
import { contactPatch } from './hall';
import { batch, block, round } from './hardware';

const hall = (color: number, extra: Partial<THREE.MeshStandardMaterialParameters> = {}) => backdrop(mat(color, extra), 0.3, 0.88);
const vinyl = hall(0x2c4a63, { roughness: 0.52, metalness: 0 });
const trim = hall(0xaab1b1, { roughness: 0.32, metalness: 0.9 });
const dark = hall(0x2f3537, { roughness: 0.5, metalness: 0 });
const laminate = hall(0xc9cbc6, { roughness: 0.48, metalness: 0 });
const steel = hall(0xb4babc, { roughness: 0.3, metalness: 0.9 });
const cabinet = hall(0x8d9a9f, { roughness: 0.45, metalness: 0 });
const paper = hall(0xe9e9e4, { roughness: 0.8, metalness: 0 });
const red = hall(0xa83a2e, { roughness: 0.4, metalness: 0 });

const trayWhite = mat(0xe9ece9, { roughness: 0.55, metalness: 0 });
const penBlue = mat(0x2f86b5, { roughness: 0.4, metalness: 0 });

/** A pile of finished trays as an operator carries them, long side across; origin under the pile. */
export function trayPile(max = LINE.trays.room): { group: THREE.Group; show: (n: number) => void } {
  const { cols, rows, pitch } = LINE.layout.tray;
  const [w, d] = [rows * pitch + 0.02, cols * pitch + 0.02];
  const group = new THREE.Group();
  const trays = Array.from({ length: max }, (_, k) => {
    const g = new THREE.Group();
    block(g, 0, 0.013 + k * 0.014, 0, w * 0.97, 0.026, d * 0.97, trayWhite);
    block(g, 0, 0.025 + k * 0.014, 0, w, 0.0016, d, trayWhite);
    batch(g);
    group.add(g);
    return g;
  });
  // The caps of the pens in the top tray.
  const caps = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.0078, 0.0078, 0.05, 12), penBlue, cols * rows);
  caps.castShadow = true;
  const m = new THREE.Matrix4();
  for (let i = 0; i < cols * rows; i++) caps.setMatrixAt(i, m.makeTranslation(((i % rows) - (rows - 1) / 2) * pitch, 0.025, (Math.floor(i / rows) - (cols - 1) / 2) * pitch));
  group.add(caps);
  const show = (n: number) => {
    group.visible = n > 0;
    trays.forEach((t, k) => (t.visible = k < n));
    caps.position.y = 0.024 + (Math.min(n, max) - 1) * 0.014;
  };
  show(0);
  return { group, show };
}

const bucketBlue = mat(0x2c6da0, { roughness: 0.42, metalness: 0 });
const clothBlue = mat(0x6f9fc4, { roughness: 0.95, metalness: 0 });
const bottle = mat(0xe8ebe8, { roughness: 0.35, metalness: 0 });
const toolRed = mat(0xb03026, { roughness: 0.38, metalness: 0.1 });
const black = mat(0x24282a, { roughness: 0.5, metalness: 0 });
const metal = mat(0xb4babc, { roughness: 0.3, metalness: 0.9 });

/** Height of a kit's handle above its underside. */
export const KIT_HANDLE = { clean: 0.37, service: 0.27 } as const;

/** The cleaning kit (a bucket with a spray bottle and cloths) or the toolbox. Origin under it, its handle along z. */
export function kitModel(job: Job): THREE.Group {
  const g = new THREE.Group();
  if (job === 'clean') {
    const bucket = new THREE.Mesh(new THREE.CylinderGeometry(0.135, 0.105, 0.24, 28, 1, true), bucketBlue);
    bucket.position.y = 0.12;
    bucket.material.side = THREE.DoubleSide;
    g.add(bucket);
    round(g, 0, 0.006, 0, 0.105, 0.012, bucketBlue, 28);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.137, 0.006, 8, 32).rotateX(Math.PI / 2), bucketBlue);
    rim.position.y = 0.24;
    g.add(rim);
    const bail = new THREE.Mesh(new THREE.TorusGeometry(0.137, 0.003, 6, 24, Math.PI).rotateY(Math.PI / 2), metal);
    bail.position.y = 0.232;
    g.add(bail);
    round(g, 0, KIT_HANDLE.clean, 0, 0.011, 0.09, black, 12).rotation.x = Math.PI / 2;
    round(g, 0.05, 0.19, 0.04, 0.033, 0.18, bottle, 16);
    block(g, 0.05, 0.3, 0.04, 0.022, 0.05, 0.022, black);
    block(g, 0.072, 0.316, 0.04, 0.05, 0.018, 0.018, black);
    for (const [x, z, t] of [[-0.05, 0.03, 0.2], [-0.03, -0.06, -0.3], [0.03, -0.05, 0.5]]) block(g, x, 0.232, z, 0.09, 0.034, 0.06, clothBlue).rotation.set(t, t * 2, 0.15);
  } else {
    block(g, 0, 0.085, 0, 0.2, 0.17, 0.42, toolRed);
    block(g, 0, 0.176, 0, 0.206, 0.014, 0.426, black);
    block(g, 0, 0.2, 0, 0.14, 0.034, 0.38, toolRed);
    for (const z of [-0.1, 0.1]) {
      block(g, 0, 0.238, z, 0.018, 0.05, 0.018, black);
      block(g, 0.104, 0.165, z * 1.3, 0.008, 0.04, 0.03, metal);
    }
    round(g, 0, KIT_HANDLE.service, 0, 0.012, 0.22, black, 12).rotation.x = Math.PI / 2;
  }
  batch(g);
  return g;
}

/** The stainless trolley for the finished trays. Origin on the floor in its middle, pushed toward +x. */
class CartView {
  readonly group = new THREE.Group();
  private readonly piles: ReturnType<typeof trayPile>[] = [];
  private static readonly PILE = 6;

  constructor() {
    const g = new THREE.Group();
    const [l, w] = [0.5, 0.46];
    for (const y of [0.3, 0.74]) {
      block(g, 0, y, 0, l, 0.018, w, steel);
      for (const s of [-1, 1]) {
        block(g, 0, y + 0.02, (s * w) / 2, l, 0.026, 0.006, steel);
        block(g, (s * l) / 2, y + 0.02, 0, 0.006, 0.026, w, steel);
      }
    }
    for (const sx of [-1, 1])
      for (const sz of [-1, 1]) {
        const [x, z] = [sx * (l / 2 - 0.012), sz * (w / 2 - 0.012)];
        round(g, x, sx < 0 ? 0.56 : 0.45, z, 0.012, sx < 0 ? 0.88 : 0.66, trim, 14);
        round(g, x, 0.04, z, 0.038, 0.024, dark, 18).rotation.x = Math.PI / 2;
        block(g, x, 0.09, z, 0.03, 0.04, 0.034, trim);
      }
    // The handle, behind.
    round(g, -l / 2 - 0.02, 1.0, 0, 0.014, w + 0.02, dark, 14).rotation.x = Math.PI / 2;
    for (const sz of [-1, 1]) block(g, -l / 2, 1.0, sz * (w / 2 - 0.012), 0.05, 0.02, 0.02, trim);
    batch(g);
    this.group.add(g);
    contactPatch(this.group, 0, 0.003, 0, 0.72, 0.66);
    // Two piles above, two below, each across the cart.
    for (const y of [0.75, 0.31])
      for (const x of [-0.12, 0.12]) {
        const pile = trayPile(CartView.PILE);
        pile.group.position.set(x, y, 0);
        pile.group.rotation.y = Math.PI / 2;
        this.piles.push(pile);
        this.group.add(pile.group);
      }
  }

  update(a: Frame['cart'], b: Frame['cart'], t: number): void {
    const c = a ?? b;
    this.group.visible = !!c;
    if (!c) return;
    const to = b ?? c;
    const turn = to.heading - c.heading - 2 * Math.PI * Math.round((to.heading - c.heading) / (2 * Math.PI));
    this.group.position.set(lerp(c.x, to.x, t), 0, -lerp(c.y, to.y, t));
    this.group.rotation.y = c.heading + turn * t;
    this.piles.forEach((p, i) => p.show(Math.min(CartView.PILE, Math.max(0, c.trays - i * CartView.PILE))));
  }
}

/** A screen of the plant's office software: `kind` 0 trends, 1 a table, 2 a document. */
function screen(kind: number): THREE.Material {
  if (typeof document === 'undefined') return mat(0x1b2a30);
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 288;
  const p = c.getContext('2d')!;
  p.fillStyle = kind === 2 ? '#dfe3e4' : '#12242b';
  p.fillRect(0, 0, 512, 288);
  p.fillStyle = kind === 2 ? '#2b5f9e' : '#1d4f5e';
  p.fillRect(0, 0, 512, 26);
  p.fillStyle = '#e8f0f0';
  p.font = 'bold 15px Arial';
  p.fillText(['L07  Trends', 'L07  Shift log', 'Deviation report'][kind], 12, 18);
  if (kind === 0) {
    for (let k = 0; k < 3; k++) {
      p.strokeStyle = ['#59d39a', '#e7c44f', '#62a8e8'][k];
      p.lineWidth = 2.5;
      p.beginPath();
      for (let x = 0; x <= 480; x += 6) p.lineTo(16 + x, 80 + k * 70 + Math.sin(x * 0.05 + k * 2) * 14 + Math.sin(x * 0.21 + k) * 5);
      p.stroke();
    }
  } else if (kind === 1) {
    for (let r = 0; r < 12; r++) {
      p.fillStyle = r % 2 ? '#173039' : '#1b3a44';
      p.fillRect(12, 38 + r * 20, 488, 18);
      p.fillStyle = r % 5 === 2 ? '#e7a24f' : '#b9d3d6';
      for (const [x, w] of [[20, 60], [100, 90], [210, 150 - ((r * 37) % 70)], [410, 70]]) p.fillRect(x, 44 + r * 20, w, 6);
    }
  } else {
    p.fillStyle = '#ffffff';
    p.fillRect(96, 38, 320, 250);
    p.fillStyle = '#5a6468';
    for (let r = 0; r < 15; r++) p.fillRect(120, 56 + r * 15, 272 - ((r * 53) % 110), 5);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return mat(0x000000, { map: tex, emissiveMap: tex, emissive: 0xffffff, emissiveIntensity: 0.75, roughness: 0.2, metalness: 0 });
}

/** A computer on a table top at height y, its screen facing +x, with keyboard and mouse in front. */
function computer(g: THREE.Object3D, x: number, y: number, z: number, kind: number): void {
  block(g, x, y + 0.008, z, 0.18, 0.012, 0.24, dark);
  block(g, x - 0.03, y + 0.14, z, 0.025, 0.26, 0.05, dark);
  block(g, x, y + 0.31, z, 0.022, 0.33, 0.56, dark);
  const face = new THREE.Mesh(new THREE.PlaneGeometry(0.535, 0.301), screen(kind));
  face.rotation.y = Math.PI / 2;
  face.position.set(x + 0.0118, y + 0.312, z);
  g.add(face);
  block(g, x + 0.3, y + 0.01, z, 0.14, 0.016, 0.42, dark);
  block(g, x + 0.3, y + 0.0185, z, 0.12, 0.002, 0.4, cabinet);
  block(g, x + 0.3, y + 0.014, z - 0.29, 0.1, 0.026, 0.06, dark);
}

export class FurnitureView {
  readonly group = new THREE.Group();
  /** The part of each chair that swivels. */
  private readonly seats: THREE.Group[] = [];
  private readonly cart = new CartView();
  /** The kits in their places on the rack. */
  private readonly kits: Record<Job, THREE.Group> = { clean: kitModel('clean'), service: kitModel('service') };

  constructor() {
    const g = new THREE.Group();
    for (const c of CHAIRS) this.chair(g, c.x, -c.y);
    this.desk(g);
    this.bench(g);
    this.rack(g);
    batch(g);
    this.group.add(g, this.cart.group);
  }

  private chair(g: THREE.Group, x: number, z: number): void {
    const seatTop = 0.8 - SIT.drop - 0.005;
    const base = new THREE.Group();
    base.position.set(x, 0, z);
    round(base, 0, 0.24, 0, 0.026, seatTop - 0.28, trim, 16);
    round(base, 0, 0.1, 0, 0.04, 0.06, dark, 16);
    for (let k = 0; k < 5; k++) {
      const a = (k / 5) * Math.PI * 2 + 0.3;
      block(base, Math.cos(a) * 0.14, 0.085, -Math.sin(a) * 0.14, 0.28, 0.026, 0.04, trim).rotation.y = a;
      round(base, Math.cos(a) * 0.27, 0.03, -Math.sin(a) * 0.27, 0.029, 0.034, dark, 16).rotation.set(Math.PI / 2, 0, a);
    }
    g.add(base);
    contactPatch(this.group, x, 0.003, z, 0.95, 0.95);
    // Built facing +x, like the people sitting on them.
    const seat = new THREE.Group();
    seat.position.set(x, 0, z);
    const cushion = new THREE.Mesh(new RoundedBoxGeometry(0.46, 0.07, 0.47, 4, 0.03), vinyl);
    cushion.position.set(0.04, seatTop - 0.035, 0);
    const back = new THREE.Mesh(new RoundedBoxGeometry(0.05, 0.42, 0.42, 4, 0.024), vinyl);
    back.position.set(-0.2, seatTop + 0.33, 0);
    back.rotation.z = 0.12;
    for (const m of [cushion, back]) m.castShadow = m.receiveShadow = true;
    seat.add(cushion, back);
    block(seat, -0.2, seatTop + 0.06, 0, 0.02, 0.36, 0.06, trim).rotation.z = 0.08;
    block(seat, -0.06, seatTop - 0.085, 0, 0.3, 0.03, 0.2, dark);
    batch(seat);
    this.seats.push(seat);
    this.group.add(seat);
  }

  private desk(g: THREE.Group): void {
    const w = DESK.front - DESK.back;
    const x = (DESK.front + DESK.back) / 2;
    const len = DESK.to - DESK.from;
    const z = -(DESK.from + DESK.to) / 2;
    block(g, x, DESK.top - 0.0125, z, w, 0.025, len, laminate);
    block(g, DESK.back + 0.06, DESK.top - 0.2, z, 0.016, 0.3, len - 0.1, cabinet);
    for (let k = 0; k <= 3; k++) {
      const dz = z - len / 2 + 0.05 + (k * (len - 0.1)) / 3;
      block(g, x - 0.1, 0.36, dz, 0.06, 0.7, 0.04, trim);
      block(g, x, 0.02, dz, w - 0.1, 0.035, 0.05, trim);
    }
    contactPatch(this.group, x, 0.003, z, w + 0.25, len + 0.25);
    CHAIRS.forEach((c, i) => computer(g, DESK.back + 0.24, DESK.top, -c.y, i));
    // The shift log, a tray of papers and a phone between the places.
    const between = -(CHAIRS[0].y + CHAIRS[1].y) / 2;
    block(g, DESK.front - 0.2, DESK.top + 0.014, between, 0.22, 0.026, 0.16, red);
    block(g, DESK.back + 0.2, DESK.top + 0.03, -(CHAIRS[1].y + CHAIRS[2].y) / 2, 0.3, 0.05, 0.22, dark);
    block(g, DESK.back + 0.2, DESK.top + 0.06, -(CHAIRS[1].y + CHAIRS[2].y) / 2, 0.28, 0.012, 0.2, paper);
  }

  /** A wire rack for the kits, with the stock of cloths and bottles below. */
  private rack(g: THREE.Group): void {
    const d = RACK.front - RACK.back;
    const len = RACK.to - RACK.from;
    const x = (RACK.from + RACK.to) / 2;
    const z = -(RACK.front + RACK.back) / 2;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) round(g, x + sx * (len / 2 - 0.02), 0.5, z + sz * (d / 2 - 0.02), 0.013, 1, steel, 12);
    for (const y of [0.16, RACK.top - 0.012]) {
      block(g, x, y, z, len, 0.02, d, steel);
      for (const sz of [-1, 1]) block(g, x, y - 0.018, z + sz * (d / 2 - 0.02), len - 0.04, 0.016, 0.01, trim);
    }
    for (const [dx, w, h, m] of [[-0.45, 0.34, 0.26, paper], [-0.05, 0.3, 0.2, cabinet], [0.36, 0.36, 0.3, laminate]] as const) block(g, x + dx, 0.17 + h / 2, z, w, h, d - 0.1, m);
    contactPatch(this.group, x, 0.003, z, len + 0.25, d + 0.25);
    for (const job of ['clean', 'service'] as const) {
      this.kits[job].position.set(KITS[job].x, RACK.top, z);
      this.kits[job].rotation.y = job === 'service' ? Math.PI / 2 : 0.4;
      this.group.add(this.kits[job]);
    }
  }

  private bench(g: THREE.Group): void {
    const w = BENCH.front - BENCH.back;
    const x = (BENCH.front + BENCH.back) / 2;
    const len = BENCH.to - BENCH.from;
    const z = -(BENCH.from + BENCH.to) / 2;
    const y = BENCH.top;
    block(g, x, y - 0.015, z, w, 0.03, len, steel);
    for (const dz of [-len / 2 + 0.04, 0, len / 2 - 0.04]) for (const dx of [-w / 2 + 0.04, w / 2 - 0.04]) block(g, x + dx, (y - 0.03) / 2, z + dz, 0.04, y - 0.03, 0.04, trim);
    block(g, x, 0.25, z, w - 0.06, 0.02, len - 0.06, steel);
    // Drawers under one half.
    block(g, x, y - 0.29, z - len / 4, w - 0.1, 0.5, len / 2 - 0.12, cabinet);
    for (let k = 0; k < 4; k++) {
      block(g, BENCH.front - 0.046, y - 0.1 - k * 0.125, z - len / 4, 0.012, 0.112, len / 2 - 0.14, laminate);
      block(g, BENCH.front - 0.034, y - 0.075 - k * 0.125, z - len / 4, 0.014, 0.012, 0.16, trim);
    }
    contactPatch(this.group, x, 0.003, z, w + 0.3, len + 0.3);
    // A force tester, a microscope, a screen at the back and racks of pens under test.
    const tz = z - len / 4;
    block(g, x - 0.06, y + 0.03, tz, 0.3, 0.06, 0.26, dark);
    for (const s of [-1, 1]) round(g, x - 0.1, y + 0.3, tz + s * 0.09, 0.011, 0.5, trim, 16);
    block(g, x - 0.1, y + 0.55, tz, 0.08, 0.04, 0.26, dark);
    block(g, x - 0.1, y + 0.36, tz, 0.07, 0.05, 0.22, cabinet);
    round(g, x - 0.1, y + 0.25, tz, 0.009, 0.16, steel, 12);
    const mz = z + len / 4 - 0.1;
    block(g, x, y + 0.012, mz, 0.24, 0.024, 0.2, dark);
    block(g, x - 0.09, y + 0.16, mz, 0.04, 0.28, 0.05, laminate);
    const tube = round(g, x - 0.02, y + 0.25, mz, 0.026, 0.16, laminate, 20);
    tube.rotation.z = -0.35;
    round(g, x, y + 0.12, mz, 0.016, 0.07, dark, 16);
    for (const s of [-1, 1]) round(g, x + 0.045, y + 0.335, mz + s * 0.03, 0.012, 0.05, dark, 12).rotation.z = -0.6;
    computer(g, BENCH.back + 0.12, y, z + 0.08, 0);
    for (const dz of [0.52, 0.66]) {
      block(g, x + 0.05, y + 0.02, z + dz, 0.22, 0.04, 0.1, paper);
      for (let k = 0; k < 5; k++) round(g, x - 0.03 + k * 0.04, y + 0.08, z + dz, 0.0085, 0.12, cabinet, 10);
    }
  }

  /** The chairs turn with whoever sits on them, and the cart goes where it is pushed. */
  update({ a, b, alpha }: { a: Frame; b: Frame; alpha: number }): void {
    this.cart.update(a.cart, b.cart, alpha);
    const people: readonly PersonFrame[] = b.people;
    for (const job of ['clean', 'service'] as const) this.kits[job].visible = !people.some((p) => p.kit === job);
    CHAIRS.forEach((c, i) => {
      const p = people.find((q) => q.sit > 0 && Math.hypot(q.x - SIT.back * Math.cos(q.heading) - c.x, q.y - SIT.back * Math.sin(q.heading) - c.y) < 0.2);
      this.seats[i].rotation.y = p ? p.heading : 0;
    });
  }
}
