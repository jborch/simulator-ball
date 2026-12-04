// The operators as the simulation moves them (src/sim/people.ts): gowned cleanroom figures that
// walk, read the alarm on a handheld HMI, work with their hands at a machine or the test bench, and
// sit on the chairs, facing the line or typing at the computer.
import * as THREE from 'three';
import type { Act } from '../sim/people';
import type { Frame, PersonFrame } from '../sim/protocol';
import { SIT } from '../sim/floor';
import { lerp } from './build';
import { cloth } from './oddities';
import { contactPatch } from './hall';
import { KIT_HANDLE, kitModel, trayPile } from './furniture';
import { hardware } from './hardware';
import type { Sample } from './interp';
import { fabricTexture } from './textures';

/** Joints of the operator model (tools/blender/machine.py): heights, and lengths below the joint. */
const HIP = 0.88;
const NECK = 1.47;
const SHOULDER = { x: 0.19, y: 1.413 };
const ELBOW = 0.29;
const THIGH = 0.43;
const SHIN = 0.449;
/** A step (half a walking cycle) is this long (m). */
const STEP = 0.7;

const smooth = (t: number) => t * t * (3 - 2 * t);
const wrapAngle = (a: number) => a - 2 * Math.PI * Math.round(a / (2 * Math.PI));
/** The handheld HMI hangs in a holster at the back of the right hip (screen out) when it isn't read. */
const HOLSTER = new THREE.Vector3(-0.172, 0.93, -0.08);
const CARRIED = new THREE.Quaternion().setFromRotationMatrix(
  new THREE.Matrix4().makeRotationY(-0.35).multiply(new THREE.Matrix4().makeBasis(new THREE.Vector3(0, 0, 1), new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, -1, 0))),
);
const READ = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.5, 0, 0));

/** One operator (hood, mask and goggles, coverall, gloves). Origin at the feet, facing +z. */
class Operator {
  readonly group = new THREE.Group();
  /** Everything above the floor: moves down and back when the operator sits. */
  private readonly body = new THREE.Group();
  private readonly legs: { thigh: THREE.Object3D; shin: THREE.Object3D }[] = [];
  private readonly arms: THREE.Object3D[] = [];
  /** Elbow pivots (bend, then a turn about the upper arm) and the forearms' roll inside them. */
  private readonly elbows: THREE.Object3D[] = [];
  private readonly forearms: THREE.Object3D[] = [];
  /** Palm centres, for the tablet held between them. */
  private readonly palms: THREE.Object3D[] = [];
  private readonly head: THREE.Object3D;
  private readonly tablet: THREE.Object3D;
  /** 0..1, easing toward what the simulation says: walking, and what the hands do. */
  private walk = 0;
  private readonly doing = { read: 0, type: 0, work: 0, wipe: 0, carry: 0, push: 0, kit: 0, touch: 0 };
  /** The trays in their hands. */
  private readonly trays = trayPile();
  /** The kit they carry in one hand or have put down beside them, and the cloth they wipe with. */
  private readonly kits = { clean: kitModel('clean'), service: kitModel('service') };
  private readonly rag = cloth(0.02, 0.15);

  constructor(
    private readonly id: number,
    clothes: number,
    skin: number,
  ) {
    this.group.add(this.body);
    this.body.add(hardware('Smock'));
    this.head = hardware('Head', 0, NECK, 0);
    this.body.add(this.head);
    for (const side of [-1, 1]) {
      const thigh = hardware('Thigh', side * 0.09, HIP, 0);
      const shin = hardware('Shin', 0, -THIGH, 0);
      thigh.add(shin);
      const arm = hardware('Sleeve', side * SHOULDER.x, SHOULDER.y, 0);
      // Bend at the elbow, then turn about the upper arm (brings the hands in front of the body).
      const elbow = new THREE.Object3D();
      elbow.position.y = -ELBOW;
      elbow.rotation.order = 'YXZ';
      // The glove is modelled as the +x hand; mirror it for the other one.
      const forearm = hardware('Forearm');
      if (side < 0) forearm.scale.x = -1;
      const palm = new THREE.Object3D();
      palm.position.set(-0.016, -0.3, 0.004);
      forearm.add(palm);
      elbow.add(forearm);
      arm.add(elbow);
      this.body.add(arm, thigh);
      this.arms.push(arm);
      this.elbows.push(elbow);
      this.forearms.push(forearm);
      this.palms.push(palm);
      this.legs.push({ thigh, shin });
    }
    this.tablet = hardware('Tablet');
    this.body.add(this.tablet, this.trays.group);
    this.group.add(this.kits.clean, this.kits.service);
    this.rag.rotation.z = Math.PI / 2;
    this.palms[1].add(this.rag);
    // Garments share their finish across one operator, with subtle variation between operators.
    const fabric = (zip: boolean) =>
      new THREE.MeshPhysicalMaterial({ color: clothes, map: fabricTexture(zip), roughness: 0.82, sheen: 0.6, sheenRoughness: 0.7, sheenColor: 0xffffff });
    const coverall = fabric(true);
    const plain = fabric(false);
    const face = new THREE.MeshStandardMaterial({ color: skin, roughness: 0.74 });
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        if (o.material.name === 'Cleanroom textile') o.material = coverall;
        if (o.material.name === 'Cleanroom textile plain') o.material = plain;
        if (o.material.name === 'Complexion') o.material = face;
      }
    });
  }

  /** Places and poses the operator. `dt`: seconds since the last call, or null to take the pose at once. */
  update(p: PersonFrame, t: number, dt: number | null): void {
    const ease = dt === null ? 1 : 1 - Math.exp(-dt * 6);
    this.walk += (Math.min(1, p.v / 0.8) - this.walk) * ease;
    const toward = (k: keyof typeof this.doing, acts: Act[]) => (this.doing[k] += ((acts.includes(p.act) ? 1 : 0) - this.doing[k]) * ease);
    toward('read', ['read']);
    toward('type', ['type']);
    toward('work', ['work', 'door']);
    toward('wipe', ['wipe']);
    toward('carry', ['carry']);
    toward('push', ['push']);
    toward('touch', ['touch']);
    const { walk } = this;
    this.doing.kit += ((p.kit && !p.down ? 1 : 0) - this.doing.kit) * ease;
    const { read, type, work, wipe, carry, push, kit, touch } = this.doing;
    const busy = read + type + work + wipe + carry + push + touch;
    const sit = smooth(p.sit);
    const phase = (p.walked / STEP) * Math.PI;
    const idle = t * 1.7 + this.id * 1.9;
    this.group.position.set(p.x, 0, -p.y);
    this.group.rotation.y = p.heading + Math.PI / 2;

    // The legs reach from the hips to the feet, which stay on the floor while the body sits down,
    // plus the swing of the walk: the leg coming forward bends at the knee.
    const back = SIT.back * sit;
    const hip = HIP - SIT.drop * sit;
    const reach = Math.min(Math.hypot(back, hip), THIGH + SHIN - 1e-4);
    const bend = Math.acos(Math.min(1, (THIGH * THIGH + reach * reach - SHIN * SHIN) / (2 * THIGH * reach)));
    const thigh = Math.atan2(back, hip) + bend;
    const shin = Math.atan2(back - THIGH * Math.sin(thigh), hip - THIGH * Math.cos(thigh));
    let low = 0;
    this.legs.forEach((leg, k) => {
      const ph = phase + k * Math.PI;
      const swing = Math.sin(ph) * 0.4 * walk;
      const flex = Math.max(0, -Math.cos(ph)) * 0.75 * walk;
      leg.thigh.rotation.x = -thigh + swing - flex * 0.35;
      leg.shin.rotation.x = thigh - shin + flex;
      low = Math.max(low, THIGH * Math.cos(leg.thigh.rotation.x) + SHIN * Math.cos(leg.thigh.rotation.x + leg.shin.rotation.x));
    });
    // The standing foot carries the body (the soles are 1 mm off the hip height's round figure).
    this.body.position.set(0, low - HIP + 0.001, -back);

    const swing = Math.sin(phase) * 0.42 * walk;
    const sway = Math.sin(idle * 0.6) * 0.025;
    this.arms.forEach((arm, k) => {
      const side = k ? 1 : -1;
      const a = (k ? swing : -swing) * 0.75;
      // Each pose: upper arm forward and out, elbow bent and turned in, palm turned (+ up, - down).
      const poses: [number, number[]][] = [
        // Hanging, or swinging with the walk; the elbow bends more on the forward swing.
        // (An arm with a kit in its hand hardly swings.)
        [Math.max(0, 1 - busy), k === 1 ? [a * (1 - 0.8 * kit), 0.07 + 0.1 * kit, (-0.22 - Math.max(0, -a) * 0.5) * (1 - 0.7 * kit), 0, 0.15] : [a, 0.07, -0.22 - Math.max(0, -a) * 0.5, 0, 0.15]],
        // Palms turned up under the tablet's edges.
        [read, [-0.34 + sway, 0.12, -1.16 - sway, 0.42, 0.75]],
        // Forearms level over the desk, fingers going.
        [type, [-0.36, 0.1, -1.2 + Math.sin(t * 9 + k * 2.1 + this.id) * 0.02, 0.3, -1.2]],
        // Reaching in at belt height, the hands by turns.
        [work, [-0.8 + Math.sin(t * 1.3 + k * 2.4 + this.id) * 0.14, 0.04, -0.45 + Math.sin(t * 2.1 + k * 1.7 + this.id) * 0.2, 0.2, -0.6]],
        // One hand wipes to and fro with the cloth, the other holds on.
        [wipe, k === 1 ? [-0.92 + Math.sin(t * 0.7 + this.id) * 0.16, 0.06 + Math.sin(t * 3.4) * 0.2, -0.4 + Math.sin(t * 0.9) * 0.12, 0.15 + Math.sin(t * 3.4) * 0.25, -1.2] : [-0.7, 0.2, -0.55, 0.1, -0.5]],
        // Forearms level under the trays, held close.
        [carry, [-0.1, 0.06, -1.42 + Math.sin(phase * 2) * 0.015 * walk, 0.12, 1.2]],
        // Both hands on the cart's handle.
        [push, [-0.52, 0.06, -0.62, 0.02, -1.3]],
        // One finger on the HMI's screen now and then, the other arm down.
        [touch, k === 1 ? [-0.86 + Math.max(0, Math.sin(t * 1.9 + this.id)) * 0.16, 0.02, -0.75, 0.28 + Math.sin(t * 0.8) * 0.12, -0.9] : [0.02, 0.07, -0.2, 0, 0.15]],
      ];
      const sum = poses.reduce((n, [w]) => n + w, 0);
      const v = [0, 1, 2, 3, 4].map((i) => poses.reduce((n, [w, q]) => n + w * q[i], 0) / sum);
      arm.rotation.set(v[0], 0, side * v[1]);
      this.elbows[k].rotation.set(v[2], -side * v[3], 0);
      this.forearms[k].rotation.y = side * v[4];
    });
    const look = Math.sin(idle * 0.23);
    const still = Math.max(0, 1 - busy);
    this.head.rotation.set(0.06 + read * (0.36 + Math.sin(idle * 0.4) * 0.03) + type * 0.12 + (work + wipe) * 0.3 + touch * 0.2, look * (0.25 * (1 - walk) * still + 0.06 * (1 - still)), 0);

    // The HMI: at the hip, or between the palms, screen tilted up toward the face.
    this.group.updateMatrixWorld(true);
    const inv = this.body.matrixWorld.clone().invert();
    const [l, r] = this.palms.map((palm) => palm.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv));
    const held = l.add(r).multiplyScalar(0.5);
    held.y += 0.01;
    this.tablet.position.copy(HOLSTER).lerp(held, read);
    this.tablet.quaternion.copy(CARRIED).slerp(READ, read);
    // The kit hangs from the hand, or stands on the floor beside them.
    const hand = this.palms[1].getWorldPosition(new THREE.Vector3());
    this.group.worldToLocal(hand);
    for (const job of ['clean', 'service'] as const) {
      const g = this.kits[job];
      g.visible = p.kit === job;
      if (!g.visible) continue;
      g.position.set(lerp(0.56, hand.x + 0.05, kit), lerp(0, hand.y - KIT_HANDLE[job] - 0.015, kit), lerp(0.02, hand.z, kit));
      g.rotation.y = 0;
    }
    this.rag.visible = wipe > 0.4;
    this.trays.show(p.carry);
    this.trays.group.position.set(0, held.y + 0.035, held.z + 0.04);
  }
}

const CLOTHES = [0xc9d6dc, 0xdfe3e2, 0xb6c9d4, 0xd7dcd7];
const SKIN = [0xf1c27d, 0xe0ac69, 0xc68642, 0x8d5524, 0xffdbac];

/** Between two frames of the same operator. */
function between(a: PersonFrame, b: PersonFrame, t: number): PersonFrame {
  return {
    ...b,
    x: lerp(a.x, b.x, t),
    y: lerp(a.y, b.y, t),
    heading: a.heading + wrapAngle(b.heading - a.heading) * t,
    v: lerp(a.v, b.v, t),
    walked: lerp(a.walked, b.walked, t),
    sit: lerp(a.sit, b.sit, t),
  };
}

export class PeopleView {
  readonly group = new THREE.Group();
  private readonly operators = new Map<number, Operator>();

  update(sample: Sample, dt: number): void {
    const { a, b, alpha } = sample;
    // Anyone in either frame: people come and go behind the shut door, which is shut in the first
    // frame when they come and in the last when they go, but not all the way in between.
    const here = [...b.people, ...a.people.filter((p) => !b.people.some((q) => q.id === p.id))];
    for (const p of here) {
      let op = this.operators.get(p.id);
      const fresh = !op?.group.visible;
      if (!op) {
        op = new Operator(p.id, CLOTHES[p.id % CLOTHES.length], SKIN[p.id % SKIN.length]);
        op.group.userData.track = { cls: 'person', id: `person-${p.id}` };
        contactPatch(op.group, 0, 0.004, 0.02, 0.62, 0.5);
        this.operators.set(p.id, op);
        this.group.add(op.group);
      }
      op.group.visible = true;
      const before = a.people.find((q) => q.id === p.id);
      op.update(before ? between(before, p, alpha) : p, sample.t, fresh ? null : dt);
    }
    for (const [id, op] of this.operators) if (!here.some((p) => p.id === id)) op.group.visible = false;
  }
}

/** How far the airlock door is open at the sampled moment. */
export const doorAt = ({ a, b, alpha }: { a: Frame; b: Frame; alpha: number }) => lerp(a.door, b.door, alpha);
