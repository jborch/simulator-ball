import './style.css';
import * as THREE from 'three';
import { connectRemote } from './sim/client';
import type { Frame } from './sim/protocol';
import { LINE } from './sim/config';
import { trackLength } from './sim/track';
import { CaptureFeed, captureParams } from './view/capture';
import { visibleObjects } from './view/oracle';
import { CameraFx } from './view/camerafx';
import { Hud } from './view/hud';
import { IncidentsView } from './view/incidents';
import { MaskCollector, MaskRender } from './view/mask';
import { IncidentViews } from './view/views';
import { FrameBuffer } from './view/interp';
import { LineView } from './view/line';
import { loadModels } from './view/models';
import { Monitor } from './view/monitor';
import { FurnitureView } from './view/furniture';
import { PeopleView, doorAt } from './view/people';
import { SceneView } from './view/scene';
import { Stage } from './view/stage';

// `?capture=1`: opened by the server's headless Chrome to stream one camera over RTSP.
const capture = captureParams();
if (capture) document.body.classList.add('capture');
const clientName = capture ? `camera-${new URLSearchParams(location.search).get('cam') ?? 'overview'}` : `browser-${Math.random().toString(36).slice(2, 6)}`;
const client = connectRemote(clientName);
const frames = new FrameBuffer(trackLength(LINE.track));
const hud = new Hud(LINE, (c) => client.send(c));
const stage = new Stage(document.querySelector('#view')!);
const side = document.querySelector<HTMLElement>('#side')!;
// The capture feed is the bare camera view: no panels to make room for, no DOM labels.
const sideInset = () => (capture ? 0 : side.offsetWidth + 12);
stage.showLabels = !capture;
stage.setInsetRight(sideInset(), true);

client.onFrame = (f) => frames.push(f, performance.now() / 1000);
client.onEvents = (es) => hud.addEvents(es);
// A new connection may be to a restarted server (sim time back at 0), so start the buffer over.
client.onConnection = (state) => {
  frames.reset();
  hud.connection(state);
};

// CATCH.AI reporting runs on the server (on when it has an API key). The topbar button turns it
// on/off for the line, so every viewer sees the change.
let reporting = false;
client.onReporting = (s) => {
  reporting = s !== null;
  hud.reporting(s);
};
hud.onReportingOff = () => {
  client.setReporting(false);
  hud.reporting(null);
};
hud.onToggleReporting = () => {
  client.setReporting(!reporting);
  hud.reporting(reporting ? null : { state: 'connecting' });
};

const models = await loadModels();
const line = new LineView(LINE, models);
stage.scene.add(line.group);
// Surroundings that vary per run (lighting, wear), the operators and the visible incidents.
const scene = new SceneView(LINE, stage, line.movers);
const people = new PeopleView();
const furniture = new FurnitureView();
stage.scene.add(people.group, furniture.group);
const incidents = new IncidentsView(LINE, models, line.movers);
stage.scene.add(incidents.group);
// Camera realism (`fx=1`; the server sets it on the RTSP feeds unless CAMERA_REALISM=off). It
// follows the selected fixed camera; works in a normal browser too, for a look at the effect.
const params = new URLSearchParams(location.search);
const fx = params.get('fx') === '1' ? new CameraFx(stage.renderer, stage.scene, stage.camera, params.get('cam') ?? 'overview') : null;
let simT = 0;
if (fx) stage.renderOverride = () => fx.render(stage.camera, simT);

// `?mask=1` (with capture and fx): renders the camera's mask instead of its picture (see mask.ts) and
// hands it to the server's page through `window.__cameraMask` once enough frames are in.
const mask =
  capture && params.get('mask') === '1'
    ? { render: new MaskRender(stage.scene, line.group, { background: line.maskRoles().background, transient: [...line.maskRoles().transient, incidents.group, people.group] }), collect: new MaskCollector(1280, 720), frames: Number(params.get('frames') ?? 300), from: 0, seed: null as number | null, done: false }
    : null;
if (mask) {
  if (fx) fx.geometryOnly = true;
  stage.renderer.toneMapping = THREE.NoToneMapping;
}

// Object oracle: a capture feed reports the boxes of the objects it sees, 5 times a second, when the
// server asks for them (RTSP_OBJECTS=1). Taken with the camera's pose at render time.
let lastObjects = 0;
function reportObjects(camera: THREE.Camera): void {
  const send = window.__cameraObjects;
  const now = Date.now();
  if (!send || now - lastObjects < 200) return;
  lastObjects = now;
  void send(JSON.stringify({ time: new Date(now).toISOString(), objects: visibleObjects(stage.scene, camera) }));
}
// Incident views: where each visible incident and oddity shows in this feed, every 2 s, for the
// incident log (see views.ts). Only when the server asks for them (INCIDENT_LOG is set).
const views = capture && !mask ? new IncidentViews(stage.renderer, stage.scene) : null;
let lastViews = 0;
let current: Frame | null = null;
function reportViews(camera: THREE.Camera): void {
  const send = window.__cameraViews;
  const now = Date.now();
  // One of them every 250 ms, round and round: each is measured every couple of seconds, and no
  // frame of the feed waits for more than one.
  if (!send || !views || !current || now - lastViews < 250) return;
  lastViews = now;
  const lens = fx ? (x: number, y: number) => fx.lensPoint(x, y) : (x: number, y: number): [number, number] => [x, y];
  void send(JSON.stringify({ time: new Date(now).toISOString(), views: views.measure(camera, current.incidents, current.oddities, lens) }));
}
if (fx)
  fx.onPosed = (camera) => {
    reportObjects(camera);
    reportViews(camera);
  };
const bounds = line.bounds();
const monitor = new Monitor(LINE, stage, () => bounds, sideInset);
new ResizeObserver(() => monitor.insetChanged()).observe(side);

// Click a mover to inspect it; a ring marks the selection.
const ray = new THREE.Raycaster();
const ring = new THREE.Mesh(
  new THREE.RingGeometry(0.085, 0.095, 40),
  new THREE.MeshBasicMaterial({ color: 0x4fc3ff, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
);
ring.rotation.x = -Math.PI / 2;
ring.position.y = 0.002;
ring.visible = false;
stage.labels.domElement.addEventListener('click', (ev) => {
  const r = stage.labels.domElement.getBoundingClientRect();
  ray.setFromCamera(new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1), stage.camera);
  const hit = ray.intersectObjects(line.movers.map((m) => m.root), true)[0];
  let o: THREE.Object3D | null = hit?.object ?? null;
  while (o && o.userData.moverId === undefined) o = o.parent;
  hud.selectedMover = (o?.userData.moverId as number | undefined) ?? null;
  ring.removeFromParent();
  if (o) o.add(ring);
  ring.visible = !!o;
});

let last = performance.now() / 1000;
let lastHud = 0;
function loop() {
  const now = performance.now() / 1000;
  const dt = now - last;
  last = now;
  const sample = frames.sample(now);
  if (sample) {
    simT = sample.t;
    current = sample.b;
    if (!mask) scene.update(sample.b);
    people.update(sample, dt);
    furniture.update(sample);
    stage.hall.door(doorAt(sample));
    incidents.update(sample.b.incidents);
    if (fx) {
      fx.setSeed(sample.b.scene.seed);
      fx.exposure = scene.exposure;
    }
    line.update(sample, frames);
    if (now - lastHud > 0.1) {
      lastHud = now;
      hud.update(sample.b);
    }
  }
  if (hud.selectedMover === null) ring.visible = false;
  if (mask) {
    mask.render.apply();
    try {
      stage.render();
      if (sample && !mask.done) collectMask(mask, sample.b, now);
    } finally {
      mask.render.restore();
    }
  } else stage.render();
  if (capture && !fx) {
    reportObjects(stage.camera);
    reportViews(stage.camera);
  }
  feed?.frame();
  if (!capture) requestAnimationFrame(loop);
}
/**
 * Takes the frame just rendered into the mask, while the line runs (so the robots go through their
 * motions), all with one scene seed (one mounting of the camera): if it changes, the mask starts over.
 */
function collectMask(m: NonNullable<typeof mask>, f: Frame, now: number): void {
  if (f.scene.seed !== m.seed) {
    m.seed = f.scene.seed;
    m.collect = new MaskCollector(1280, 720);
    m.from = 0;
  }
  // Give the frame buffer a moment to fill, so the movers are where the line has them.
  if (!m.from) m.from = now + 2;
  if (now < m.from || f.machine !== 'Execute') return;
  m.collect.add(stage.renderer.domElement);
  if (m.collect.frames < m.frames) return;
  m.done = true;
  const png = m.collect.png();
  if (window.__cameraMask) void window.__cameraMask(png, m.seed);
  else console.info('[mask] done (open it through the API: GET /api/cameras/<id>/mask.png)');
}

// A capture feed renders on its own steady clock (each render is one video frame); a screen
// renders with the display.
const feed = capture && !mask ? new CaptureFeed(stage.renderer.domElement, capture) : null;
// A feed whose WebGL context is lost (GPU pressure, a driver reset) would stream black forever:
// reload the page, which reconnects and resumes streaming.
if (capture) {
  stage.renderer.domElement.addEventListener('webglcontextlost', () => {
    console.error('[capture] WebGL context lost; reloading the page');
    setTimeout(() => location.reload(), 1000);
  });
}
if (capture) setInterval(loop, 1000 / capture.fps);
else loop();

// Dev-only handle for poking at the scene from the console (e.g. moving the camera).
if (import.meta.env.DEV) Object.assign(window, { THREE, line: { stage, view: line, client, frames, monitor } });

