// The enclosure round the line: glazed walls in aluminium frames along both rows of machines, closed
// bays round the ends of the loop, a clear roof, and the sliding guard doors (src/sim/guards.ts).
import * as THREE from 'three';
import { END_BAY, ENCLOSURE_TOP, GUARD_DOORS, type GuardDoorDef } from '../sim/guards';
import { BELT_Y, TABLE } from './build';
import { clearMaterial } from './clear';
import { contactPatch } from './hall';
import { batch, block, finish, hose, plate, profile, round, warning } from './hardware';

/** Top of the decks, on which the walls stand. */
const DECK = BELT_Y + TABLE;
const H = ENCLOSURE_TOP - DECK;
const POST = 0.028;
const RAIL = 0.026;
/** The leaves run in two planes, this far either side of the wall's. */
const TRACK = 0.009;
const SILL = DECK + 0.055;
const HEAD = ENCLOSURE_TOP - 0.04;
/**
 * The walls and doors are sheet steel up to here, glazed above: the machines' tables and what stands
 * on them are seen from the aisle over it, and the cameras inside, which look down at the decks, see
 * steel behind the machines rather than the room beyond (and the legs of whoever walks past).
 */
export const PANEL_TOP = DECK + 0.6;

const alu = finish.zinc;
const dark = finish.graphite;
const rubber = finish.seal;
const gasket = finish.seal;
const panel = finish.powder;
/** The steel in the walls and doors, seen from inside and out. */
const sheet = new THREE.MeshStandardMaterial({ color: 0xc9ccc6, roughness: 0.5, metalness: 0, side: THREE.DoubleSide });
/** The roof is clearer than the walls: the overview looks through it. */
const roofGlass = clearMaterial({ color: 0xc4d2d0, edge: 0x7f9a96, opacity: [0.045, 0.3], roughness: 0.06, power: 2.4, envMapIntensity: 0.7, specularCap: 0.1 });

/** A fixed pane between two points on the floor plan (world x, z), from y0 to y1, in its black gasket. */
function pane(g: THREE.Object3D, a: [number, number], b: [number, number], y0: number, y1: number, material: THREE.Material = finish.glass): void {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(len, y1 - y0), material);
  mesh.position.set((a[0] + b[0]) / 2, (y0 + y1) / 2, (a[1] + b[1]) / 2);
  mesh.rotation.y = -Math.atan2(b[1] - a[1], b[0] - a[0]);
  g.add(mesh);
  if (material !== finish.glass) return;
  for (const y of [y0, y1]) {
    const strip = block(g, mesh.position.x, y, mesh.position.z, len, 0.005, 0.005, gasket);
    strip.rotation.y = mesh.rotation.y;
    strip.castShadow = false;
  }
}

/** A wall without a door: rails at the sill, the top of the steel panel and the head; the panel below, glass above. */
function wall(g: THREE.Object3D, a: [number, number], b: [number, number], sill = SILL): void {
  for (const y of [sill, PANEL_TOP, HEAD]) profile(g, [a[0], y, a[1]], [b[0], y, b[1]], RAIL);
  pane(g, a, b, sill + RAIL / 2, PANEL_TOP - RAIL / 2, sheet);
  pane(g, a, b, PANEL_TOP + RAIL / 2, HEAD - RAIL / 2);
  if (sill !== SILL) return;
  // A kick strip down to the deck.
  const kick = block(g, (a[0] + b[0]) / 2, DECK + 0.022, (a[1] + b[1]) / 2, Math.hypot(b[0] - a[0], b[1] - a[1]), 0.044, 0.012, dark);
  kick.rotation.y = -Math.atan2(b[1] - a[1], b[0] - a[0]);
}

function post(g: THREE.Object3D, x: number, z: number, foot = DECK): void {
  profile(g, [x, foot, z], [x, ENCLOSURE_TOP, z], POST);
  block(g, x, foot + 0.007, z, 0.056, 0.014, 0.056, dark);
}

/** One leaf of a guard door, its middle at the origin: a pane in a slim frame, with a handle at its outer edge. */
function leaf(w: number, h: number, sign: number, out: number): THREE.Group {
  const g = new THREE.Group();
  const edge = 0.016;
  // Steel up to the walls' panel line (the leaf's middle is at the middle of the door), glass above.
  const split = PANEL_TOP - (SILL + HEAD) / 2;
  const steel = new THREE.Mesh(new THREE.PlaneGeometry(w - 2 * edge, split + h / 2 - edge), sheet);
  steel.position.y = (split - h / 2 + edge) / 2;
  const glass = new THREE.Mesh(new THREE.PlaneGeometry(w - 2 * edge, h / 2 - edge - split), finish.glass);
  glass.position.y = (split + h / 2 - edge) / 2;
  g.add(steel, glass);
  block(g, 0, split, 0, w, edge, 0.013, alu).castShadow = false;
  for (const s of [-1, 1]) {
    block(g, (s * (w - edge)) / 2, 0, 0, edge, h, 0.013, alu).castShadow = false;
    block(g, 0, (s * (h - edge)) / 2, 0, w, edge, 0.013, alu).castShadow = false;
    // Rollers in the head rail, guides in the sill.
    for (const y of [-1, 1]) round(g, s * (w / 2 - 0.07), y * (h / 2 + 0.004), 0, 0.009, 0.009, dark, 12).rotation.x = Math.PI / 2;
  }
  // A bow handle on the outside, and the actuator of the interlock at the top of the same edge.
  const hx = sign * (w / 2 - 0.045);
  for (const y of [-0.17, -0.05]) round(g, hx, y, out * 0.019, 0.006, 0.026, dark, 10).rotation.x = Math.PI / 2;
  round(g, hx, -0.11, out * 0.032, 0.0075, 0.15, rubber, 12);
  block(g, sign * (w / 2 - 0.03), h / 2 - 0.028, out * 0.012, 0.04, 0.018, 0.012, dark);
  batch(g);
  return g;
}

interface Door {
  leaves: { group: THREE.Group; home: number; slide: number; half: number; width: number }[];
  lamp: THREE.MeshStandardMaterial;
}

export class EnclosureView {
  readonly group = new THREE.Group();
  private readonly doors: Door[];

  constructor() {
    const g = new THREE.Group();
    const rows = [1, -1].map((sign) => GUARD_DOORS.filter((d) => Math.sign(d.y) === sign).sort((a, b) => a.x - b.x));
    const bounds = new Map<GuardDoorDef, [number, number]>();
    for (const row of rows) {
      const edges = [row[0].x - row[0].w / 2, ...row.map((d) => d.x + d.w / 2)];
      row.forEach((d, i) => bounds.set(d, [edges[i], edges[i + 1]]));
      edges.forEach((x, i) => {
        // Where one machine is deeper than the next, a return closes the step between their fronts.
        const planes = [row[i - 1], row[i]].filter(Boolean).map((d) => -d.y);
        const outer = planes.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
        const inner = planes.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a));
        post(g, x, outer);
        const step = Math.abs(outer - inner);
        if (step > 0.12) {
          post(g, x, inner);
          wall(g, [x, inner], [x, outer]);
          profile(g, [x, ENCLOSURE_TOP - RAIL / 2, inner], [x, ENCLOSURE_TOP - RAIL / 2, outer], RAIL);
        } else if (step > 0.005) block(g, x, DECK + H / 2, (outer + inner) / 2, POST, H, step, alu);
        // Ends of the row: back along the side of the machine to the end bay.
        if (i === 0 || i === edges.length - 1) wall(g, [x, outer], [x, Math.sign(outer) * END_BAY.y]);
      });
    }
    this.ends(g, rows.map((row) => [bounds.get(row[0])![0], bounds.get(row[row.length - 1])![1]]));
    this.roof(g, bounds);
    this.doors = GUARD_DOORS.map((d) => this.door(g, d, bounds.get(d)!));
    batch(g);
    this.group.add(g);
  }

  /** Frame, rails, interlock and leaves of a guard door. */
  private door(g: THREE.Group, d: GuardDoorDef, [x0, x1]: [number, number]): Door {
    const z = -d.y;
    const out = Math.sign(z);
    const x = (x0 + x1) / 2;
    const clear = x1 - x0 - POST;
    for (const y of [SILL, HEAD]) {
      // Double track: a channel with a rib in the middle.
      block(g, x, y, z, clear, 0.01, 0.046, alu);
      for (const dz of [-0.0215, 0, 0.0215]) block(g, x, y + (y === SILL ? 0.009 : -0.009), z + dz, clear, 0.01, 0.003, alu);
    }
    block(g, x, DECK + 0.024, z, clear, 0.05, 0.012, dark);
    profile(g, [x0, ENCLOSURE_TOP - RAIL / 2, z], [x1, ENCLOSURE_TOP - RAIL / 2, z], RAIL);
    // A coded interlock switch by each post, wired up into the head rail.
    for (const s of [-1, 1]) {
      const sx = x + s * (clear / 2 - 0.035);
      block(g, sx, HEAD - 0.03, z + out * 0.03, 0.05, 0.02, 0.016, dark);
      hose(g, [[sx - s * 0.02, HEAD - 0.022, z + out * 0.034], [sx - s * 0.03, HEAD + 0.004, z + out * 0.038], [sx - s * 0.03, HEAD + 0.02, z + out * 0.02]], 0.0024, rubber, false);
    }
    const label = plate(g, x, ENCLOSURE_TOP - 0.013, z + out * 0.016, 0.13, 0.024, d.id.replace('DOOR', 'DOOR '), 'INTERLOCKED');
    if (out < 0) label.rotation.y = Math.PI;
    const sticker = new THREE.Group();
    warning(sticker, 0, 0, 0, 0.06);
    sticker.position.set(x - 0.11, ENCLOSURE_TOP - 0.1, z + out * 0.02);
    if (out < 0) sticker.rotation.y = Math.PI;
    // Status lamp of the interlock: green when shut, yellow while a leaf is open.
    const lamp = new THREE.MeshStandardMaterial({ color: 0x34c759, emissive: 0x34c759, emissiveIntensity: 1, roughness: 0.4 });
    const dot = new THREE.Mesh(new THREE.SphereGeometry(0.008, 12, 8), lamp);
    dot.position.set(x + 0.09, ENCLOSURE_TOP - 0.013, z + out * 0.016);
    this.group.add(dot);

    const overlap = 0.02;
    const w = (clear + overlap) / 2;
    const h = HEAD - SILL - 0.022;
    const leaves = [-1, 1].map((half) => {
      const group = leaf(w, h, half, out);
      const home = x + half * (clear / 2 - w / 2);
      // The two halves run in different planes, so either slides in front of the other.
      group.position.set(home, (SILL + HEAD) / 2, z + half * TRACK);
      group.name = `${d.id} ${half}`;
      this.group.add(group);
      return { group, home, slide: -half * (clear - w), half, width: w };
    });
    return { leaves, lamp };
  }

  /** The bays round the ends of the loop stand on the floor: enamelled panels below, glass above. */
  private ends(g: THREE.Group, rows: number[][]): void {
    for (const dir of [-1, 1]) {
      const x = dir * END_BAY.x;
      const edge = rows.map((r) => r[dir < 0 ? 0 : 1]);
      for (const s of [-1, 1]) {
        const z = s * END_BAY.y;
        const from = edge[s < 0 ? 0 : 1];
        post(g, x, z, 0.1);
        round(g, x, 0.05, z, 0.011, 0.1, alu, 12);
        round(g, x, 0.012, z, 0.034, 0.022, rubber);
        contactPatch(g, x, 0.004, z, 0.18, 0.18);
        post(g, from, z);
        wall(g, [from, z], [x, z], DECK - 0.004);
        profile(g, [from, ENCLOSURE_TOP - RAIL / 2, z], [x, ENCLOSURE_TOP - RAIL / 2, z], RAIL);
        block(g, (from + x) / 2, 0.45, z, Math.abs(x - from) - POST, 0.7, 0.014, panel);
        for (const y of [0.1, 0.81]) profile(g, [from, y, z], [x, y, z], RAIL);
        block(g, (from + x) / 2, 0.048, z, Math.abs(x - from) - POST, 0.088, 0.01, rubber);
      }
      wall(g, [x, -END_BAY.y], [x, END_BAY.y], DECK - 0.004);
      profile(g, [x, ENCLOSURE_TOP - RAIL / 2, -END_BAY.y], [x, ENCLOSURE_TOP - RAIL / 2, END_BAY.y], RAIL);
      for (const y of [0.1, 0.81]) profile(g, [x, y, -END_BAY.y], [x, y, END_BAY.y], RAIL);
      for (const s of [-1, 1]) block(g, x, 0.45, s * END_BAY.y * 0.5, 0.014, 0.7, END_BAY.y - 0.02, panel);
      block(g, x + dir * 0.01, 0.45, 0, 0.004, 0.7, 0.02, alu);
      // Kick strips down to the floor.
      block(g, x, 0.048, 0, 0.01, 0.088, 2 * END_BAY.y - POST, rubber);
    }
  }

  /** A clear roof on a spine over the middle of the line, with a rafter at each post. */
  private roof(g: THREE.Group, bounds: Map<GuardDoorDef, [number, number]>): void {
    const y = ENCLOSURE_TOP - RAIL / 2;
    const sheet = (x0: number, x1: number, z0: number, z1: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0, Math.abs(z1 - z0)), roofGlass);
      m.rotation.x = -Math.PI / 2;
      m.position.set((x0 + x1) / 2, ENCLOSURE_TOP + 0.002, (z0 + z1) / 2);
      g.add(m);
    };
    const thin = (a: number[], b: number[]) => profile(g, a, b, 0.02);
    thin([-END_BAY.x, y, 0], [END_BAY.x, y, 0]);
    for (const [d, [x0, x1]] of bounds) {
      sheet(x0, x1, 0, -d.y);
      thin([x0, y, 0], [x0, y, -d.y]);
      thin([x1, y, 0], [x1, y, -d.y]);
    }
    for (const dir of [-1, 1])
      for (const s of [-1, 1]) {
        const row = [...bounds].filter(([d]) => Math.sign(-d.y) === s).map(([, b]) => b[dir < 0 ? 0 : 1]);
        const from = dir < 0 ? Math.min(...row) : Math.max(...row);
        sheet(Math.min(from, dir * END_BAY.x), Math.max(from, dir * END_BAY.x), 0, s * END_BAY.y);
      }
  }

  /** One half of a guard door, to put something on it (its middle is the origin). */
  leaf(door: number, half: number): { group: THREE.Group; width: number } {
    return this.doors[door].leaves.find((l) => l.half === half)!;
  }

  /** `guards`: how far each door is open (see Frame.guards). */
  update(guards: readonly number[]): void {
    this.doors.forEach((d, i) => {
      const k = guards[i] ?? 0;
      const open = Math.abs(k);
      const eased = open * open * (3 - 2 * open);
      for (const l of d.leaves) l.group.position.x = l.home + (Math.sign(k) === l.half ? l.slide * eased : 0);
      const color = open > 0 ? 0xffc400 : 0x34c759;
      d.lamp.color.setHex(color);
      d.lamp.emissive.setHex(color);
    });
  }
}
