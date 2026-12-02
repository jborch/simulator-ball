// The operators as the simulation moves them (src/sim/people.ts): gowned cleanroom figures that
// walk, stand at a station reading the alarm, and sit on the chairs.
import * as THREE from 'three';
import type { Frame, PersonFrame } from '../sim/protocol';
import { SIT } from '../sim/floor';
import { lerp } from './build';
import { contactPatch } from './hall';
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
/** How the handheld HMI is carried, and how it is read. */
const CARRIED = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -Math.PI / 2));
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
  /** 0..1, easing toward what the simulation says: walking, and reading the HMI. */
  private walk = 0;
  private read = 0;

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
    this.body.add(this.tablet);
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
    this.read += ((p.reading ? 1 : 0) - this.read) * ease;
    const { walk, read } = this;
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
      arm.rotation.set(lerp(a, -0.34 + sway, read), 0, side * lerp(0.07, 0.12, read));
      // The elbow bends more on the forward swing.
      this.elbows[k].rotation.set(lerp(-0.22 - Math.max(0, -a) * 0.5, -1.16 - sway, read), -side * 0.42 * read, 0);
      // Palms turned up under the tablet's edges when reading.
      this.forearms[k].rotation.y = side * lerp(0.15, 0.75, read);
    });
    const look = Math.sin(idle * 0.23);
    this.head.rotation.set(lerp(0.06, 0.42 + Math.sin(idle * 0.4) * 0.03, read), look * lerp(0.25 * (1 - walk), 0.06, read), 0);

    // The HMI: in the right hand by the leg, or between the palms, screen tilted up toward the face.
    this.group.updateMatrixWorld(true);
    const inv = this.body.matrixWorld.clone().invert();
    const [l, r] = this.palms.map((palm) => palm.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv));
    const held = l.clone().add(r).multiplyScalar(0.5);
    held.y += 0.01;
    const down = l.clone();
    down.x -= 0.012;
    down.y -= 0.1;
    this.tablet.position.copy(down).lerp(held, read);
    this.tablet.quaternion.copy(CARRIED).slerp(READ, read);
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
