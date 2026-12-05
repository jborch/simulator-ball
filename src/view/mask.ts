// Camera masks (`?mask=1` on a capture page; see src/server/masks.ts): which parts of a camera's
// picture are machine and which aren't, for the VMS to leave out of its judgement what lies beyond
// the machine. The page renders the scene flat through the camera, with the same lens as its feed:
// the machine (bases, decks, stations, belt, movers, camera posts) black, everything else (the hall,
// its floor, the enclosure and its glass, the HMIs, furniture, people) white. Glass and other clear
// parts are left out, so whatever is seen through them decides. What comes and goes on the machines
// (incidents, oddities, dirt: the groups given as transient, and anything marked
// `userData.maskTransient`, wherever it hangs) is left out as well: it lies on the machine, which
// stays black.
//
// A machine moves, so the mask is made from many frames: a pixel is machine if the machine covered it
// in any of them (a robot's arm sweeping across the wall behind it, a pen passing on a mover).
import * as THREE from 'three';

const BLACK = new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.DoubleSide, fog: false });
const WHITE = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, fog: false });
type Role = 'machine' | 'background' | 'hidden';

/** Clear and see-through materials: glass, the roof, contact shadows, glows. */
function seeThrough(m: THREE.Material): boolean {
  const p = m as THREE.MeshPhysicalMaterial;
  return m.transparent || m.opacity < 1 || (p.transmission ?? 0) > 0 || !m.colorWrite;
}

export class MaskRender {
  private readonly roles = new WeakMap<THREE.Object3D, Role>();
  private readonly background: Set<THREE.Object3D>;
  private readonly transient: Set<THREE.Object3D>;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly machine: THREE.Object3D,
    roles: { background: THREE.Object3D[]; transient: THREE.Object3D[] },
  ) {
    this.background = new Set(roles.background);
    this.transient = new Set(roles.transient);
  }

  private readonly saved: { o: THREE.Object3D; material: THREE.Material | THREE.Material[]; visible: boolean }[] = [];
  private savedScene: { background: THREE.Scene['background']; fog: THREE.Scene['fog'] } | null = null;

  /**
   * Call right before rendering, after everything has been updated for the frame, and `restore()`
   * right after: the views go on updating their own materials and what they show between frames.
   */
  apply(): void {
    this.savedScene = { background: this.scene.background, fog: this.scene.fog };
    this.scene.background = WHITE.color;
    this.scene.fog = null;
    this.scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      const drawn = mesh.isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite;
      if (!drawn && !this.transient.has(o)) return;
      this.saved.push({ o, material: mesh.material, visible: o.visible });
      if (!drawn || this.role(o) === 'hidden') o.visible = false;
      else mesh.material = this.role(o) === 'machine' ? BLACK : WHITE;
    });
  }

  restore(): void {
    for (const { o, material, visible } of this.saved) {
      if (material) (o as THREE.Mesh).material = material;
      o.visible = visible;
    }
    this.saved.length = 0;
    if (this.savedScene) Object.assign(this.scene, this.savedScene);
    this.savedScene = null;
  }

  private role(o: THREE.Object3D): Role {
    const known = this.roles.get(o);
    if (known) return known;
    const mesh = o as THREE.Mesh;
    const materials = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).filter(Boolean);
    let role: Role = 'background';
    if ((o as THREE.Sprite).isSprite || materials.some(seeThrough)) role = 'hidden';
    else {
      let inMachine = false;
      for (let p: THREE.Object3D | null = o; p; p = p.parent) {
        if (this.transient.has(p) || p.userData.maskTransient) {
          role = 'hidden';
          break;
        }
        if (this.background.has(p)) break;
        if (p === this.machine) {
          inMachine = true;
          break;
        }
      }
      if (role !== 'hidden' && inMachine) role = 'machine';
    }
    this.roles.set(o, role);
    return role;
  }
}

/**
 * Collects rendered frames of a mask: a pixel ends up machine (black) if it was dark in any frame.
 * `png()` gives the result as a PNG, white where nothing of the machine ever was.
 */
export class MaskCollector {
  private readonly acc = document.createElement('canvas');
  private readonly ctx: CanvasRenderingContext2D;
  /** A thumbnail of each frame, to check it before it goes in. */
  private readonly thumb = document.createElement('canvas');
  private readonly thumbCtx: CanvasRenderingContext2D;
  frames = 0;

  constructor(width: number, height: number) {
    this.acc.width = width;
    this.acc.height = height;
    this.ctx = this.acc.getContext('2d', { willReadFrequently: true })!;
    this.ctx.fillStyle = '#fff';
    this.ctx.fillRect(0, 0, width, height);
    this.thumb.width = 64;
    this.thumb.height = 36;
    this.thumbCtx = this.thumb.getContext('2d', { willReadFrequently: true })!;
  }

  /**
   * Call right after the WebGL render, while its drawing buffer still holds the frame. A frame
   * without any white in it is no picture of the scene (the hall is always in view somewhere: a
   * canvas that lost its contents, or a page that is being reloaded) and would black out the whole
   * mask, so it's left out. Returns whether the frame went in.
   */
  add(source: HTMLCanvasElement): boolean {
    this.thumbCtx.drawImage(source, 0, 0, this.thumb.width, this.thumb.height);
    const t = this.thumbCtx.getImageData(0, 0, this.thumb.width, this.thumb.height).data;
    let light = 0;
    for (let i = 0; i < t.length; i += 4) if (t[i] + t[i + 1] + t[i + 2] >= 3 * 128) light++;
    if (light === 0) return false;
    this.ctx.globalCompositeOperation = 'darken';
    this.ctx.drawImage(source, 0, 0, this.acc.width, this.acc.height);
    this.frames++;
    return true;
  }

  png(): string {
    const { width, height } = this.acc;
    const img = this.ctx.getImageData(0, 0, width, height);
    const d = img.data;
    // The lens resamples the picture, so edges come out grey: half way decides.
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i] + d[i + 1] + d[i + 2] >= 3 * 128 ? 255 : 0;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    this.ctx.globalCompositeOperation = 'copy';
    this.ctx.putImageData(img, 0, 0);
    return this.acc.toDataURL('image/png').slice('data:image/png;base64,'.length);
  }

  get canvas(): HTMLCanvasElement {
    return this.acc;
  }
}
