// Draws what develops on the machines before they stop (the gradual kinds in src/sim/incidents.ts):
// small things at first, which grow with how far each has developed. Each piece belongs to the view
// of the equipment it is on, which creates it the first time it is needed.
import * as THREE from 'three';
import type { GradualKind } from '../sim/incidents';
import type { Frame } from '../sim/protocol';
import { mat } from './build';
import { finish } from './hardware';
import { shows } from './views';

/** How far a gradual incident has developed on a piece of equipment, 0..1. */
export const wearOf = (f: Frame, kind: GradualKind, target: string): number => f.incidents.find((x) => x.kind === kind && x.target === target)?.k ?? 0;

/** Deterministic noise 0..1, so every viewer sees the same. */
const scatter = (i: number, k: number) => (((Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1) + 1) % 1;

const OIL = new THREE.MeshPhysicalMaterial({ color: 0x1c1004, roughness: 0.22, metalness: 0, transparent: true, opacity: 0.93, clearcoat: 0.35, clearcoatRoughness: 0.2 });
const SHAVING = mat(0xeef1ee, { roughness: 0.5, metalness: 0, side: THREE.DoubleSide });
const LINER = mat(0xe2cf9f, { roughness: 0.6, metalness: 0, side: THREE.DoubleSide });
const FABRIC = mat(0xd9d4c4, { roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
const RUBBER = mat(0x25292b, { roughness: 0.7, metalness: 0, side: THREE.DoubleSide });

/** A tube or strip whose shape changes: keeps one mesh and swaps its geometry. */
class Shape {
  readonly mesh: THREE.Mesh;
  constructor(parent: THREE.Object3D, material: THREE.Material) {
    this.mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
    this.mesh.castShadow = this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    parent.add(this.mesh);
  }
  set(g: THREE.BufferGeometry): void {
    this.mesh.geometry.dispose();
    this.mesh.geometry = g;
  }
}

/** The air line to a gripper, out of its clips: a loop that hangs lower and lower beside the tool. */
export class LooseHose {
  private readonly shape: Shape;
  /** `key`: what it shows, for the incident views (views.ts). */
  constructor(parent: THREE.Object3D, key: string) {
    this.shape = new Shape(parent, finish.pipe);
    shows(this.shape.mesh, key);
  }
  /** `top`: the gland on the carriage; `tool`: the height of the tool's port. */
  update(k: number, top: number, tool: number, t: number): void {
    this.shape.mesh.visible = k > 0;
    if (k <= 0) return;
    const sway = Math.sin(t * 4.1) * 0.012 * k;
    const out = 0.03 + 0.085 * k;
    const low = Math.min(tool, top - 0.02) - 0.02 - 0.11 * k;
    const curve = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(0.03, top + 0.02, 0.012),
        new THREE.Vector3(0.03 + out * 0.7, top - 0.03 * (1 - k), 0.03),
        new THREE.Vector3(0.03 + out + sway, (top + low) / 2, 0.045),
        new THREE.Vector3(0.022 + out * 0.6 + sway, low, 0.045),
        new THREE.Vector3(0.026, (tool + low) / 2 + 0.01, 0.03),
        new THREE.Vector3(0.016, tool, 0.012),
      ],
      false,
      'centripetal',
    );
    this.shape.set(new THREE.TubeGeometry(curve, 36, 0.0034, 8));
  }
}

/** Oil from a gantry's axis: it runs down the front of a leg and spreads in a puddle at its foot. */
export class OilLeak {
  private readonly runs: { mesh: THREE.Mesh; at: number; length: number }[] = [];
  private readonly puddle: THREE.Mesh;
  /** `x`, `z`: the middle of the leg's front face; `top`, `foot`: from where to where; `width` of the face. */
  constructor(
    parent: THREE.Object3D,
    private readonly at: { x: number; z: number; top: number; foot: number; width: number },
    key: string,
  ) {
    const { x, z, foot, width } = at;
    for (let i = 0; i < 5; i++) {
      // A run narrows upwards and ends in a fat drop.
      const w = width * [0.3, 0.07, 0.16, 0.05, 0.1][i];
      const shape = new THREE.Shape();
      shape.moveTo(-w * 0.45, 0);
      shape.bezierCurveTo(-w * 0.2, -0.35, -w * 0.75, -0.6, -w * 0.5, -0.94);
      shape.bezierCurveTo(-w * 0.9, -1, w * 0.9, -1, w * 0.5, -0.94);
      shape.bezierCurveTo(w * 0.8, -0.65, w * 0.25, -0.3, w * 0.45, 0);
      const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape, 10), OIL);
      mesh.position.set(x + [-0.12, 0.33, 0.14, -0.4, 0.42][i] * width, at.top, z + 0.0008 + i * 0.0001);
      parent.add(mesh);
      this.runs.push({ mesh, at: [0, 0.2, 0.1, 0.35, 0.5][i], length: [1, 0.5, 0.75, 0.3, 0.62][i] });
    }
    const pool = new THREE.Shape();
    const n = 48;
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const r = 1 + 0.13 * Math.sin(2 * a + 1) + 0.08 * Math.sin(5 * a) + 0.05 * Math.sin(9 * a + 2);
      if (i) pool.lineTo(Math.cos(a) * r, Math.sin(a) * r * 0.8);
      else pool.moveTo(r, 0);
    }
    this.puddle = new THREE.Mesh(new THREE.ShapeGeometry(pool).rotateX(-Math.PI / 2), OIL);
    this.puddle.position.set(x, foot, z + 0.02);
    parent.add(this.puddle);
    for (const m of [this.puddle, ...this.runs.map((r) => r.mesh)]) shows(m, key);
  }
  update(k: number): void {
    const height = this.at.top - this.at.foot;
    for (const { mesh, at, length } of this.runs) {
      const l = Math.min(1, Math.max(0, (k - at) / 0.5)) * length;
      mesh.visible = l > 0.01;
      mesh.scale.set(0.5 + 0.5 * Math.min(1, k * 1.6), l * height, 1);
    }
    const pool = Math.max(0, k - 0.45) / 0.55;
    this.puddle.visible = pool > 0;
    this.puddle.scale.setScalar(0.02 + 0.12 * Math.sqrt(pool));
  }
}

/** Curls of plastic shaved off by a press: they pile up round its cup and along the belt. */
export class Debris {
  private readonly curls: THREE.InstancedMesh;
  private static readonly N = 220;
  /** `spots`: where they gather, station-local (a, y, r) with how far they spread. */
  constructor(parent: THREE.Object3D, spots: { a: number; y: number; r: number; da: number; dr: number }[], key: string) {
    this.curls = new THREE.InstancedMesh(new THREE.TorusGeometry(0.0034, 0.00085, 5, 10, 4.2), SHAVING, Debris.N);
    this.curls.castShadow = true;
    this.curls.frustumCulled = false;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    for (let i = 0; i < Debris.N; i++) {
      const s = spots[i % spots.length];
      // Denser and higher in the middle of each pile; the first ones to fall are the lowest.
      const rad = Math.sqrt(scatter(i, 1)) * (0.45 + (0.55 * i) / Debris.N);
      const a = scatter(i, 2) * Math.PI * 2;
      const h = Math.max(0, 1 - rad) * 0.016 * (i / Debris.N);
      q.setFromEuler(new THREE.Euler(scatter(i, 3) * 3, scatter(i, 4) * 6, scatter(i, 5) * 3));
      m.compose(new THREE.Vector3(s.a + Math.cos(a) * rad * s.da, s.y + 0.002 + h, -(s.r + Math.sin(a) * rad * s.dr)), q, new THREE.Vector3().setScalar(0.7 + 0.8 * scatter(i, 6)));
      this.curls.setMatrixAt(i, m);
    }
    parent.add(this.curls);
    shows(this.curls, key);
  }
  update(k: number): void {
    this.curls.count = Math.round(Debris.N * Math.min(1, k * k * 0.7 + k * 0.3));
    this.curls.visible = this.curls.count > 0;
  }
}

/** The liner of the label roll off its rollers: a loop of it hangs down in front of the applicator. */
export class LabelWeb {
  private readonly shape: Shape;
  constructor(parent: THREE.Object3D, key: string) {
    this.shape = new Shape(parent, LINER);
    shows(this.shape.mesh, key);
  }
  /** Between the roll and the rewind, at (x, y) in the applicator's own frame. */
  update(k: number, from: [number, number], to: [number, number], z: number, t: number): void {
    this.shape.mesh.visible = k > 0;
    if (k <= 0) return;
    const sway = Math.sin(t * 2.3) * 0.008 * k;
    const low = Math.min(from[1], to[1]) - 0.015 - 0.15 * k;
    const bulge = 0.012 + 0.04 * k;
    const curve = new THREE.CatmullRomCurve3(
      [
        new THREE.Vector3(from[0], from[1], z),
        new THREE.Vector3(from[0] - bulge, (from[1] + low) / 2, z - 0.012 - 0.02 * k),
        new THREE.Vector3((from[0] + to[0]) / 2 + sway, low, z - 0.016 - 0.03 * k + sway),
        new THREE.Vector3(to[0] + bulge, (to[1] + low) / 2, z - 0.012 - 0.015 * k),
        new THREE.Vector3(to[0], to[1], z),
      ],
      false,
      'centripetal',
    );
    const w = 0.0075;
    const pos: number[] = [];
    const idx: number[] = [];
    const n = 40;
    for (let i = 0; i <= n; i++) {
      const p = curve.getPoint(i / n);
      // It twists as it runs off.
      const twist = Math.sin((i / n) * Math.PI) * 0.9 * k;
      const d = new THREE.Vector3(Math.sin(twist) * w, 0, Math.cos(twist) * w);
      pos.push(p.x - d.x, p.y, p.z - d.z, p.x + d.x, p.y, p.z + d.z);
      if (i) idx.push(2 * i - 2, 2 * i - 1, 2 * i, 2 * i, 2 * i - 1, 2 * i + 1);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    this.shape.set(g);
  }
}

/**
 * The belt's splice coming apart: each strand opens across its width, and the two ends lift with the
 * fabric showing along the tear. Drawn in the splice's own frame (x along the belt, z across).
 */
export class OpenSplice {
  private readonly flaps: { pivot: THREE.Group; dir: number }[] = [];
  private readonly gaps: THREE.Mesh[] = [];
  constructor(parent: THREE.Object3D, strands: [number, number][], key: string) {
    for (const [r0, r1] of strands) {
      const w = r1 - r0;
      const gap = new THREE.Mesh(new THREE.PlaneGeometry(1, w).rotateX(-Math.PI / 2), mat(0x070808, { roughness: 1 }));
      gap.position.set(0, 0.0004, -(r0 + r1) / 2);
      parent.add(gap);
      shows(gap, key);
      this.gaps.push(gap);
      for (const dir of [-1, 1]) {
        // Hinged where the belt is still sound, the torn edge up.
        const pivot = new THREE.Group();
        pivot.position.set(dir * 0.034, 0.0008, -(r0 + r1) / 2);
        const flap = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.0016, w * 0.98), RUBBER);
        flap.position.x = -dir * 0.015;
        flap.castShadow = true;
        pivot.add(flap);
        for (let i = 0; i < 9; i++) {
          const l = 0.004 + 0.007 * scatter(i, dir + r0 * 50);
          const thread = new THREE.Mesh(new THREE.BoxGeometry(l, 0.0007, 0.0016), FABRIC);
          thread.position.set(-dir * (0.03 + l / 2), 0, (i / 8 - 0.5) * w * 0.9);
          thread.rotation.set(0, (scatter(i, 3 + dir) - 0.5) * 0.9, (scatter(i, 5 + dir) - 0.5) * 0.7);
          pivot.add(thread);
        }
        parent.add(pivot);
        shows(pivot, key);
        this.flaps.push({ pivot, dir });
      }
    }
  }
  update(k: number): void {
    for (const g of this.gaps) {
      g.visible = k > 0;
      g.scale.x = Math.max(0.001, 0.016 * k);
    }
    this.flaps.forEach(({ pivot, dir }, i) => {
      pivot.visible = k > 0.08;
      pivot.rotation.z = -dir * (0.1 + 0.55 * k) * (i % 2 ? 1 : 0.7) * Math.min(1, k * 4);
    });
  }
}
