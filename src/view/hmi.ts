// The two HMIs (HMIS in src/sim/guards.ts): a touchscreen on a column at the aisle, with a lamp on top
// that blinks yellow while a camera warning waits to be read and is steady while it is being seen to.
import * as THREE from 'three';
import type { HmiDef } from '../sim/guards';
import type { Frame, WarningFrame } from '../sim/protocol';
import { mat } from './build';
import { contactPatch } from './hall';
import { batch, block, finish, plate, profile, round } from './hardware';

const W = 1024;
const H = 576;
/** Middle of the screen, and of the lamp: above the enclosure, so it is seen from the other side too (m). */
const SCREEN_Y = 1.24;
const LAMP_Y = 2.06;
const AMBER = 0xffb000;
/** A lamp blinks on and off once in this time (s). */
const BLINK = 1;

const dark = finish.graphite;
const red = mat(0xac312b, { roughness: 0.38 });
const amber = mat(0xe5b542);

function header(p: CanvasRenderingContext2D, color: string, ink: string, text: string): void {
  p.fillStyle = '#1b2427';
  p.fillRect(0, 0, W, H);
  p.fillStyle = color;
  p.fillRect(0, 0, W, 58);
  p.fillStyle = ink;
  p.font = 'bold 30px Arial';
  p.fillText(text, 22, 40);
}

function keys(p: CanvasRenderingContext2D, names: [string, string][]): void {
  const w = (W - 60 - (names.length - 1) * 18) / names.length;
  p.textAlign = 'center';
  names.forEach(([name, color], i) => {
    p.fillStyle = color;
    p.fillRect(30 + i * (w + 18), 480, w, 72);
    p.fillStyle = '#eef4f1';
    p.font = 'bold 26px Arial';
    p.fillText(name, 30 + i * (w + 18) + w / 2, 525);
  });
  p.textAlign = 'left';
}

/** Breaks a line of text to fit. */
function wrap(p: CanvasRenderingContext2D, text: string, width: number): string[] {
  const lines = [''];
  for (const word of text.split(' ')) {
    const longer = `${lines.at(-1)} ${word}`.trim();
    if (p.measureText(longer).width <= width || !lines.at(-1)) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return lines;
}

/** With nothing to read: the line with its stations, and its figures. */
function overview(p: CanvasRenderingContext2D): void {
  header(p, '#2b3a3f', '#e8efec', 'L07  PEN ASSEMBLY');
  p.font = '22px Arial';
  p.fillText('AUTO', 520, 38);
  p.fillStyle = '#3ccf72';
  p.beginPath();
  p.arc(500, 31, 9, 0, Math.PI * 2);
  p.fill();
  p.strokeStyle = '#7f9a97';
  p.lineWidth = 6;
  p.beginPath();
  p.roundRect(40, 112, 600, 200, 100);
  p.stroke();
  ['EM11', 'EM12', 'EM13', 'EM14', 'EM15', 'EM60', 'EM50', 'EM41', 'EM40', 'EM32'].forEach((id, i) => {
    const x = 120 + (i % 5) * 110;
    const y = i < 5 ? 94 : 294;
    p.fillStyle = '#26363a';
    p.fillRect(x - 32, y, 64, 36);
    p.fillStyle = '#3ccf72';
    p.fillRect(x - 32, y + 30, 64, 6);
    p.fillStyle = '#dce6e3';
    p.font = 'bold 17px Arial';
    p.fillText(id, x - 24, y + 23);
  });
  ['OUTPUT', 'TRAYS', 'MATERIALS', 'DOORS'].forEach((k, i) => {
    p.fillStyle = '#26363a';
    p.fillRect(680, 90 + i * 66, 316, 56);
    p.fillStyle = '#9fb3ae';
    p.font = '22px Arial';
    p.fillText(k, 698, 126 + i * 66);
  });
  p.fillStyle = '#26363a';
  p.fillRect(40, 388, 956, 60);
  p.fillStyle = '#9fb3ae';
  p.fillText('No camera warnings', 62, 426);
  keys(p, [['START', '#245c3a'], ['STOP', '#7a2b25'], ['RESET', '#33474c'], ['MENU', '#33474c']]);
}

/** A warning to read, or to answer. */
function page(p: CanvasRenderingContext2D, w: WarningFrame, more: number): void {
  const answer = w.state !== 'raised';
  header(p, answer ? '#2b3a3f' : '#f2b21c', answer ? '#f2d36b' : '#1b2427', answer ? 'CAMERA WARNING: BEING SEEN TO' : 'CAMERA WARNING');
  if (more) {
    p.textAlign = 'right';
    p.fillText(`+${more}`, W - 24, 40);
    p.textAlign = 'left';
  }
  p.fillStyle = '#f2d36b';
  p.font = 'bold 104px Arial';
  p.fillText(`${w.command.toUpperCase()} ${w.station}`, 36, 190);
  p.fillStyle = '#e8efec';
  p.font = '38px Arial';
  wrap(p, w.message || (w.command === 'clean' ? 'The machine looks dirty' : 'Something looks wrong here'), W - 80).slice(0, 3).forEach((line, i) => p.fillText(line, 40, 262 + i * 50));
  if (answer) p.fillText('What did you find?', 40, 440);
  keys(p, answer ? [['FIXED', '#245c3a'], ['NOTHING FOUND', '#33474c']] : [['ACCEPT', '#245c3a']]);
}

export class HmiView {
  readonly group = new THREE.Group();
  private readonly canvas = document.createElement('canvas');
  private readonly texture: THREE.CanvasTexture;
  private readonly lens = new THREE.MeshStandardMaterial({ color: 0xc98f1e, emissive: AMBER, emissiveIntensity: 0, roughness: 0.25 });
  private readonly glow: THREE.Sprite;
  private shown: string | null = null;

  /** Built facing +z, at the foot of the column. */
  constructor(
    def: HmiDef,
    private readonly hmi: number,
  ) {
    this.group.position.set(def.x, 0, -def.y);
    if (def.y > 0) this.group.rotation.y = Math.PI;
    const g = new THREE.Group();
    block(g, 0, 0.006, 0, 0.17, 0.012, 0.13, dark);
    for (const x of [-0.065, 0.065]) for (const z of [-0.045, 0.045]) round(g, x, 0.015, z, 0.007, 0.007, finish.zinc, 6);
    profile(g, [0, 0.012, 0], [0, 1.9, 0], 0.045);
    contactPatch(this.group, 0, 0.004, 0, 0.3, 0.26);
    // The panel, its emergency stop and two keys.
    block(g, 0, SCREEN_Y - 0.02, 0.045, 0.3, 0.25, 0.04, dark);
    block(g, 0, SCREEN_Y - 0.02, 0.0665, 0.31, 0.26, 0.004, finish.zinc);
    block(g, 0, SCREEN_Y, 0.0695, 0.276, 0.16, 0.002, finish.seal);
    for (const [x, color, r] of [[0.11, red, 0.015], [-0.11, finish.pipe, 0.008], [-0.075, dark, 0.008]] as const) {
      round(g, x, SCREEN_Y - 0.113, 0.071, r * 1.35, 0.006, x > 0 ? amber : finish.zinc).rotation.x = Math.PI / 2;
      round(g, x, SCREEN_Y - 0.113, 0.081, r, 0.016, color).rotation.x = Math.PI / 2;
    }
    plate(g, 0, SCREEN_Y + 0.135, 0.024, 0.09, 0.027, def.id, '24 VDC');
    // Foot and cap of the lamp.
    round(g, 0, 1.91, 0, 0.034, 0.02, dark);
    round(g, 0, 1.95, 0, 0.012, 0.07, finish.zinc, 12);
    round(g, 0, LAMP_Y - 0.065, 0, 0.036, 0.022, dark);
    round(g, 0, LAMP_Y + 0.062, 0, 0.036, 0.014, dark);
    batch(g);
    this.group.add(g);
    round(this.group, 0, LAMP_Y, 0, 0.034, 0.11, this.lens, 24);

    this.canvas.width = W;
    this.canvas.height = H;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 8;
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.268, 0.151), mat(0x000000, { roughness: 0.12, metalness: 0, emissiveMap: this.texture, emissive: 0xffffff, emissiveIntensity: 0.9 }));
    screen.position.set(0, SCREEN_Y, 0.0712);
    this.group.add(screen);

    const halo = document.createElement('canvas');
    halo.width = halo.height = 64;
    const p = halo.getContext('2d')!;
    const fade = p.createRadialGradient(32, 32, 2, 32, 32, 32);
    fade.addColorStop(0, 'rgba(255,255,255,0.55)');
    fade.addColorStop(0.35, 'rgba(255,255,255,0.14)');
    fade.addColorStop(1, 'rgba(255,255,255,0)');
    p.fillStyle = fade;
    p.fillRect(0, 0, 64, 64);
    this.glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(halo), color: AMBER, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true }));
    this.glow.scale.setScalar(0.5);
    this.glow.position.y = LAMP_Y;
    this.group.add(this.glow);
  }

  update(f: Frame, t: number): void {
    const lamp = f.warnings.lamps[this.hmi] ?? 'off';
    const lit = lamp === 'on' || (lamp === 'blink' && (t % BLINK) / BLINK < 0.5);
    this.lens.emissiveIntensity = lit ? 2.4 : 0;
    this.glow.visible = lit;
    // What is to be read goes first, then what is to be answered.
    const open = f.warnings.list.filter((w) => w.hmi === this.hmi && w.state !== 'closed');
    const first = open.find((w) => w.state === 'raised') ?? open.find((w) => w.state === 'done') ?? open[0];
    const key = first ? JSON.stringify([first.command, first.station, first.message, first.state === 'raised', open.length]) : '';
    if (key === this.shown) return;
    this.shown = key;
    const p = this.canvas.getContext('2d')!;
    if (first) page(p, first, open.length - 1);
    else overview(p);
    this.texture.needsUpdate = true;
  }
}
