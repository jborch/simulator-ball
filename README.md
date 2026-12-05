# Pen Assembly Line Simulator

A 3D simulation of a pharma (pen-injector) assembly line, modelled on the C# simulator's line
(units UN01–UN03, stations EM00–EM61). Movers ride a friction belt, stop at gates, and get
worked on by pick-and-place robots. Parts come from sub-lines with their own checks: springs
(EM10), spring bases (EM13 onto a conveyor feeding four presses, EM14A–D), labelled housings
from a dial (EM30–EM32) and cartridges de-nested into collets (EM00). Inspections reject about
17–20 % of pens, as the original line's quality figures give. Every station reports
`ItemProcessed` / `ItemsMerged` records with real timings. See [docs/PLAN.md](docs/PLAN.md) for the
first version's design and [docs/PLAN-v2.md](docs/PLAN-v2.md) for the full line.

The simulation runs on a Node server and is streamed to browsers over a WebSocket. The browser
only renders the line in 3D and sends operator commands. Every browser sees the same line, and
the line keeps running with no browser open.

```sh
npm install
npm run dev        # http://localhost:5173: server + simulation, frontend with hot reload
npm test           # headless simulation, streaming and server tests
npm run build      # typecheck + production build into dist/client and dist/server
npm start          # run the production build on http://localhost:3000
npx tsx tools/scripts/calibrate.ts   # headless calibration runs: throughput, faults, reject rates
```

`npm run dev` runs the server with [tsx](https://tsx.is) in watch mode, with Vite inside it for
the frontend. Changes under `src/view` reload the page. Changes to the simulation or the server
restart the server, which also restarts the simulation. The page reconnects by itself.

## Running in production

The server needs Node 22 or later. The build produces two parts:

- `dist/client`: the static frontend.
- `dist/server/index.js`: the server, bundled into one file. At runtime it needs the `ws` package from `node_modules`, plus `puppeteer` and `ffmpeg-static` if it streams cameras over RTSP (see [RTSP camera streams](#rtsp-camera-streams)).

```sh
npm ci                  # dev dependencies are needed for the build
npm run build
npm prune --omit=dev    # optional: what's left is dist/ plus the runtime node_modules
CATCHAI_API_KEY=... PORT=8080 npm start
```

On Windows, set the variables first (PowerShell: `$env:CATCHAI_API_KEY='...'; $env:PORT=8080; npm start`)
or put them in a `.env` file.

The server reads its configuration from environment variables. It also loads `.env.production.local`,
`.env.local`, `.env.production` and `.env` from the project root, most specific file first.
In dev it loads the `.env.development*` files instead of the `.env.production*` ones. Real
environment variables always take precedence over the files.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` (`5173` in dev) | Port to listen on |
| `HOST` | `0.0.0.0` | Interface to bind |
| `CATCHAI_API_KEY` | – | CATCH.AI API key. When set, the server reports to CATCH.AI from startup |
| `CATCHAI_URL` | demo server | CATCH.AI server root |
| `CATCHAI_AUTH` | – | Set to `none` for a CATCH.AI server with authentication off: reporting starts without an API key |
| `CATCHAI_TIME_OFFSET_HOURS` | `0` | Report every time this many hours earlier (the original simulator's `HoursToSubtractFromLoggedTime`), e.g. to fill a past window |
| `CLIENT_DIR` | `dist/client` | Directory of the built frontend |
| `LOG_REQUESTS` | off | Set to `1` to log every HTTP request. Viewer connects and disconnects are always logged |
| `RTSP_CAMERAS` | – | Cameras to stream over RTSP: comma-separated ids (`infeed,outfeed`) or `all`. Off when empty |
| `RTSP_PORT` | `18554` | RTSP port of the bundled MediaMTX (RTP/RTCP over UDP use the next two ports: `18556`, `18557`) |
| `RTSP_PUBLISH_URL` | – | Publish to an existing RTSP server instead (e.g. the VMS's MediaMTX): `rtsp://[user:pass@]host:8554/simulator`. The camera id is appended |
| `RTSP_TIMESTAMP` | off | Set to `1` to burn the wall-clock time (ISO 8601, UTC, ms) into the picture, for debugging |
| `RTSP_CHROME_ARGS` | – | Extra Chrome flags, space-separated (e.g. to choose the GPU backend) |
| `RTSP_BITRATE_KBPS` | `1500` (`4000` with realism off) | H.264 bit rate per camera |
| `CAMERA_REALISM` | on | `off` for clean rendered pictures. See [camera realism](#camera-realism-and-vision-tests) |
| `SCENE_SEED` | new every run | Seed for how the cameras are mounted and the movers' wear |
| `SCENE_SHIFT` | `clock` | `clock` (the server's local time), `day`, `evening` or `night`. See [people and shifts](#people-and-shifts) |
| `SCENE_LIGHTING` | `shift` | `shift` (follows the shift), `day`, `evening`, `night` or `dim`. Fix it (e.g. `day`) for vision runs that shouldn't see the light change at 06, 14 and 22 |
| `INCIDENTS` | `on` | `off`: [early signs of a stop](#early-signs-of-a-stop) don't happen by themselves, only when injected |
| `INCIDENT_RATE` | `1` | How many times as often as usual they happen by themselves (e.g. `3`), for more footage with known faults. Not the oddities |
| `INCIDENT_RATE_SHIFTS` | all | The shifts `INCIDENT_RATE` holds in, comma-separated (e.g. `night`); in the others they happen as usual |
| `INCIDENTS_APART` | `off` | `on`: what comes about by itself keeps apart, one early sign or oddity at a time in view of each camera (stations a camera doesn't face count with the nearest one), so a detector's find there can only be the one. One due where a camera already sees something goes to another, or waits a little. Injected ones are not held back |
| `ODDITIES` | `on` | `off`: [harmless oddities](#harmless-oddities) don't come about by themselves either |
| `MAINTENANCE` | `on` | `off`: the operators only [clean and service the machines](#cleaning-and-maintenance) when told to |
| `VMS_API_KEY` | – | Key the video system sends its [camera warnings](#camera-warnings) with. Without one that API is off |
| `INCIDENT_LOG` | – | Append what happens to every early sign and oddity to this file (JSON lines): the ground truth for vision tests |
| `MEDIAMTX_PATH` / `FFMPEG_PATH` | bundled | Use these binaries instead of the bundled ones |

The server listens on one port and handles:

- **`/ws`**: the WebSocket that viewers connect to (see [protocol](#protocol)).
- **Static files** from `dist/client`, compressed with brotli or gzip (each compressed file is cached in memory). Hashed files in `/assets` get `immutable` caching. `index.html` and `/models` are revalidated with ETags, so a new deploy shows up right away.
- **`/api`**: for the VMS, with a key ([docs/VMS-API.md](docs/VMS-API.md)): its camera warnings, the line's state as its PLC
  reports it (stations running, stopped, doors open), and per camera the guard doors in view and a mask of what isn't machine.
- **`/healthz`**: returns `ok` for load-balancer health checks.
- On `SIGTERM`/`SIGINT` it closes the viewer sockets (browsers retry and reconnect once it's back) and exits.

Notes for deploying:

- **Run one instance per line.** Each server process is one line with its own simulation. Two instances behind a load balancer would be two different lines.
- **The simulation lives in memory.** A restart starts a fresh simulation: new batch, counters at zero.
- **Every viewer can control the line**, and whoever can reach the server can run commands. There is no login (only the VMS's API has a key). Put authentication in front of the server (reverse proxy with auth, VPN or SSO gateway) before exposing it beyond a trusted network.
- **Put TLS in a reverse proxy** (nginx, Caddy, a cloud load balancer) and forward to `PORT`. The proxy must pass WebSocket upgrades on `/ws`. Over HTTPS the page connects with `wss://`. For nginx:

  ```nginx
  location /ws {
      proxy_pass http://127.0.0.1:8080;
      proxy_http_version 1.1;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection "upgrade";
      proxy_read_timeout 1h;
  }
  location / {
      proxy_pass http://127.0.0.1:8080;
  }
  ```

- **Bandwidth:** about 30 frames a second of roughly 9 KB JSON each, so under 300 KB/s per viewer before compression, plus EM40's snap curve (≈ 8 KB) for every pen. Messages are compressed with `permessage-deflate`. If a viewer falls behind, frames are skipped for it. A viewer more than 16 MB behind is disconnected.
- **Use a process manager** that restarts the server on failure, such as systemd or pm2. Example systemd unit:

  ```ini
  [Service]
  WorkingDirectory=/opt/simulator-ball
  ExecStart=/usr/bin/node dist/server/index.js
  Environment=PORT=8080
  EnvironmentFile=/etc/simulator-ball.env   # CATCHAI_API_KEY=...
  Restart=on-failure
  ```

## Cameras and controls

The view has six monitoring cameras. Pick one with the bar at the bottom or with keys **1–6**:

| Key | Camera | Shows |
| --- | --- | --- |
| 1 | Overview | The whole line, framed to the window |
| 2 | Infeed | EM10 checking springs on their track, EM11 body load + spring (two arms on one gantry), EM12 spring angle |
| 3 | Spring base | EM13 turning spring bases onto the distribution conveyor, the four EM14 presses side by side, EM15 |
| 4 | Cartridge | EM00 taking cartridges out of a 160-pocket nest into collets, the collet loop, EM41 inserting them |
| 5 | Housing | The housing dial (EM30 load, EM31 label with the pen's DataMatrix, EM32 label check) and EM40 snapping the housing on |
| 6 | Outfeed | EM60 packing trays of 32 from the destacker, EM61 checking each tray, the outfeed stack and reject rack |

The fixed cameras are defined in `src/view/cameras.ts`, in each station's own coordinates, so
they stay on their station if the layout changes. You can still orbit and zoom with the mouse.
The view then becomes a free view until you pick a camera again.

The five station cameras are mounted on the line, so you can see them in the other views. They stand
close to their station, about 30 cm above the belt, and look down at the deck at 10–15°, so each picture is mostly
machine: the movers and their labels along the bottom, the deck, the robots and feeders. Each
one stands inside the loop on a ball head and a 20 mm aluminium post bolted to the table, and its
cable runs down the post (`src/view/cameramounts.ts`, model from `tools/blender/camera_mount.py`).
The mounts are built from the cameras' nominal poses, so a camera body sits where its view is
rendered from (camera realism then shifts each feed's view by up to about 1.5 cm per run, while
the hardware stays put). A camera never sees itself: the view through a camera leaves out that
camera's own mount and its shadow (each mount is on a render layer of its own), whatever the
realism offset. At the nominal pose the model also lies behind the lens and below the picture.
The overview has no mount.

**Auto-hide** (button or **H**) hides the controls after 3 s without input, and moving the mouse
brings them back. While they're hidden, the view shows only the camera name and time, like a
monitoring feed. CATCH.AI alerts stay visible. The chosen camera and the auto-hide setting are
remembered in the browser.

**Labels** (button or **L**) shows the floating station, feeder and bin labels in the 3D view.
They're off by default; the setting is remembered in the browser, and `?labels=1` (or `0`) sets it
for one visit. The RTSP camera feeds never draw them.

For a wall display, open `/?cam=cartridge&ui=hidden`. `cam` is a camera id (`overview`,
`infeed`, `springbase`, `cartridge`, `housing`, `outfeed`). `ui=hidden` starts with the controls hidden and
auto-hide on.

## RTSP camera streams

The server can publish the camera views as RTSP streams for a VMS: H.264 (Main), 1280×720,
25 fps, a keyframe every 2 s, no B-frames, 1.5 Mbit/s (4 Mbit/s with camera realism off). The
end-to-end delay is about 0.3 s.

```sh
RTSP_CAMERAS=infeed npm start      # → rtsp://<server>:18554/infeed
# PowerShell: $env:RTSP_CAMERAS='infeed'; npm start
npm run start:cams                 # build, then stream the five station cameras (2–6, not the overview)
```

```
 headless Chrome                         ffmpeg                    MediaMTX
 /?cam=infeed&capture=1  ──WebM chunks──▶ libx264 720p25 ──RTSP──▶ :18554/infeed ──▶ VMS
 (canvas → MediaRecorder)
```

- **Everything is installed by `npm install`:** Puppeteer downloads Chrome into `.cache/puppeteer`, `ffmpeg-static` brings ffmpeg, and a postinstall script downloads MediaMTX (pinned, checksum-verified) into `vendor/mediamtx`. To fetch MediaMTX again, run `npm run fetch:mediamtx`. To skip it, set `MEDIAMTX_SKIP_DOWNLOAD=1`.
- **Each camera is one page** in a shared headless Chrome. The page (`/?cam=<id>&capture=1`, `src/view/capture.ts`) renders on a fixed 25 fps clock and records its canvas with MediaRecorder. The server pipes the recording into ffmpeg, which re-encodes it and publishes it to MediaMTX. Open that URL in a normal browser to see exactly what the stream shows.
- **The bundled MediaMTX serves only RTSP**, on ports that don't clash with a stock MediaMTX (8554/8000/8001), so it can run next to the VMS's MediaMTX. All its other protocols are off. Only this machine may publish, and anyone may read. Open TCP `18554` (and UDP `18556`–`18557` for RTP over UDP) in the firewall. To use the VMS's MediaMTX instead, set `RTSP_PUBLISH_URL`. The bundled one then doesn't start.
- **Supervised:** if Chrome, a page, ffmpeg or MediaMTX dies, or a camera sends no video for 20 s, that part is restarted with a backoff (1 s, doubling, at most 30 s).
- **GPU:** the log shows which GPU Chrome renders with (`camera infeed: WebGL renderer: …`). If it says SwiftShader, llvmpipe or *Microsoft Basic Render Driver*, Chrome has fallen back to software rendering, and the stream will stutter. On Windows this can happen when the server runs as a service (session 0). Run it in a logged-in session instead (for example, a Task Scheduler task at logon), or try `RTSP_CHROME_ARGS=--use-angle=d3d11`.
- **Cost (Apple M4):** about 30 % of one CPU core per camera across Chrome, ffmpeg and MediaMTX.

## Camera realism and vision tests

The camera feeds are meant for testing computer vision (detection, tracking, anomaly detection)
as if they came from a real line. So by default they look like an industrial IP camera, not a clean render,
and the scene changes from run to run. What there is to find in it is described under
[early signs of a stop](#early-signs-of-a-stop).

**Camera realism** (`src/view/camerafx.ts`, on unless `CAMERA_REALISM=off`) is applied to every RTSP feed:

- **Mount:** each camera sits slightly differently on every run (a centimetre or two, a degree or
  so of aim and roll, a few percent of focal length). Cameras are firmly mounted: they don't
  vibrate or move while the line runs.
- **Optics:** barrel distortion, chromatic aberration toward the edges, slight softness and vignetting.
- **Exposure:** motion blur, lamp flicker, a slight white-balance cast per camera, and sensor noise
  that grows with the gain in poor light.
- **Compression:** the lower bit rate (1.5 Mbit/s) with noise in the picture gives the usual H.264
  artefacts.

To see the effect in a browser, add `fx=1`: `/?cam=infeed&fx=1`.

**Variety between runs** (`src/view/scene.ts`) comes from the scene seed (`SCENE_SEED`, new every
run unless set). Every camera derives its share from the seed, so they all agree:

- **Lighting:** day, evening, night (ceiling lamps, now and then one out) or dim. It follows the
  shift unless you fix it from the panel or with `SCENE_LIGHTING`. The camera's gain only partly
  makes up for poor light, so the picture gets darker and noisier.
- **Movers:** each one is a slightly different colour and finish, and some are worn.

## Early signs of a stop

A stop is evident: the PLC reports it and an operator is called. What nobody sees is what leads up to
it. So part of the stops have a cause that shows on camera first (`src/sim/incidents.ts`). The line's
own sensors don't report it, the operators don't notice it, and nothing about it goes to CATCH.AI
until something stops.

**Some develop** over 6–20 minutes of running, from nothing to see until the equipment stops. How far
along one is shows in the picture, and a few also affect the process before the end:

| What the camera sees | Where | Ends in | Before that |
| --- | --- | --- | --- |
| Air hose working loose, hanging lower and lower | Any robot with a camera | Axis fault | – |
| Oil running down a gantry's leg, then a puddle | Any robot with a camera | Axis fault | – |
| Gripper working loose: parts hang askew | Robots that place parts | Axis fault | More parts dropped |
| Plastic shavings piling up | EM14 presses | Press overload | Spring bases go in harder |
| Parts riding up and leaning on the track | Bowl feeders | Feeder jam | Feeds slower |
| Label liner running off its rollers, in a loop | EM31 | Dial jam | More labels rejected |
| Empty trays stacked crooked | Destacker | Tray jam | – |
| A mover that lags, turns askew and leans | Any mover | Mover stuck | Queue behind it |
| Belt splice coming apart, its ends lifting | The belt | Belt stop | – |

**Some are out of place at once** and go round with the belt until something runs into them:

| What the camera sees | May end in |
| --- | --- |
| Pen lying loose on the belt | Catches on a gate: mover stuck |
| Part dropped on a mover | A robot runs into it: axis fault |
| Pen tilted in its fixture | The same |
| Pen fallen out of its mover (and lying on the belt) | The same; otherwise the next check rejects the mover, or EM60's robot stops when it closes on nothing |
| Pen without its spring | Press overload at EM14; otherwise the next check rejects it |

Left until it breaks, the repair takes half as long again. **Seen in time, it takes an operator
half a minute or so behind an open door and nothing stops.** They have to be told, though: that is what
[camera warnings](#camera-warnings) are for. They find what is wrong there, put it right and shut the door.
(Something on the move they wait for at the door, and hold the belt while they take it.)

On their rounds, operators do see a pen on the belt or a part on a mover if they look in at the right
door. So the night shift, which walks the most, finds some of them, and the day shift hardly any.

By default they happen by themselves, about 3 developing and 1–2 sudden ones an hour (`incidents` in
`src/sim/config.ts`), always where a camera can see them. Turn that off with `INCIDENTS=off` or in the panel,
e.g. to record what normal looks like. You can also inject one in view of a camera, and choose how long
it takes to develop. Other stops still come without any sign.

The server logs each one, and with `INCIDENT_LOG` also writes it to a file, to score a detector against:
when it started, each quarter of its development, what it stopped and how it ended (`fixed` in time, `repaired` after it had
stopped something, or `gone` with its pen). Times are in UTC and `after` is seconds since the start.
What goes round with the belt also has its `position`, as a loop position in metres (as `s` in the config): it isn't in view of the camera at `station`
all the time.

```json
{"event":"start","time":"2026-12-02T11:14:44.237Z","id":9,"kind":"oilLeak","station":"EM41","target":"EM41","severity":0}
{"event":"develop","time":"2026-12-02T11:18:02.112Z","id":9,"kind":"oilLeak","station":"EM41","target":"EM41","severity":0.25,"after":197.9}
{"event":"stop","time":"2026-12-02T11:26:41.903Z","id":9,"kind":"oilLeak","station":"EM41","target":"EM41","severity":0.9,"after":717.7,"stop":"EM41"}
{"event":"end","time":"2026-12-02T11:28:30.551Z","id":9,"kind":"oilLeak","station":"EM41","target":"EM41","severity":0.9,"after":826.3,"stop":"EM41","how":"repaired"}
```

With camera streams on, the log also says **where each one shows in each camera's picture**, so a detector's finding can be matched to
the right one, also when two are in view of the same camera at once (`src/view/views.ts`, `src/server/views.ts`). Each feed measures it
every 2 s, through its own mount and lens, and a `view` line is written when it first shows in a camera, when it moves or grows by more
than 3 % of the picture, when 20 % more or less of it is hidden, and when it leaves a camera's view. What goes round with a mover (a loose,
tilted or incomplete pen, a dropped part, a mover that drags) gets one when it comes into view, then at most every 30 s.
`views` holds every camera that sees it then: `box` is x, y, width and height as fractions of the 1280×720 picture from the top left, around
all of it, also what is hidden; `visible` is how much of it isn't behind something. A camera that doesn't see it isn't in `views`
(`{}`: no camera sees it now). Something that hasn't developed far enough to be drawn (a hose that has only just come loose) has no box yet.
Oddities get them too, marked `harmless`.

```json
{"event":"view","time":"2026-12-02T11:14:46.100Z","id":9,"kind":"oilLeak","station":"EM41","views":{"cartridge":{"box":[0.517,0.638,0.08,0.161],"visible":0.79}}}
```

For a few hours of evaluation, `INCIDENTS_APART=on` keeps them apart: one doesn't start by itself in view of a station's camera while
another one or an oddity is there, and an oddity doesn't start where one is. What goes round with a mover can still pass the other
cameras on its way; the `view` lines say where it is.

Over the WebSocket the commands are
`{ "type": "incident", "kind": "oilLeak", "station": "EM41", "seconds": 300 }`,
`{ "type": "incidents", "natural": false }` and `{ "type": "scene", "shift": "night", "lighting": "day", "seed": 42 }`.

### Camera warnings

The video system (VMS) that watches the cameras tells the operators what it sees through the line's HMIs
(`src/sim/warnings.ts`). **[docs/VMS-API.md](docs/VMS-API.md) says how, and what to build on the VMS side.** In short:

1. **The VMS posts a warning** to `/api/warnings`, with the key in `VMS_API_KEY`: `check` (something looks wrong) or
   `clean` (it looks dirty), a station and a message. The panel **Camera warnings** does the same by hand.
2. **A lamp blinks yellow.** There are two HMIs, one on each long side of the line, with a lamp on top that stands
   above the enclosure. The warning shows on the one on the station's side.
3. **An operator notices it, or doesn't.** It depends on how far away they are and which way they face: straight ahead and near by it
   takes some seconds, from afar, in the corner of the eye or through the line longer, and with their back to it they don't see it at all. So
   the night shift, up and about, soon sees it, and the day shift at the computers may take minutes.
4. **They walk over, read it and accept it.** The lamp is steady from then on.
5. **They go to the station, open the guard door and look.** Everything behind it stands still meanwhile. If something is wrong they put it right. If not,
   they have looked for nothing for 30–50 s.
6. **They walk back to the HMI and answer** what they found: *fixed*, *nothing found*, or that it had stopped the line by then. The
   VMS gets the answer, and so learns which of its warnings were right.

A stop always goes first: whoever is on the way to an HMI goes there instead, and comes back after. CATCH.AI gets the events *Camera Warning
Raised*, *Accepted*, *Fixed*, *Nothing Found*, *Too Late* and *Cancelled*, on the machine's guard door.

How long a lamp blinks before someone has read the warning, in simulation:

| | Day | Evening | Night |
| --- | --- | --- | --- |
| Half of them within | 110 s | 28 s | 23 s |
| On average | 141 s | 54 s | 38 s |

And what the warnings are worth (three runs of 28 hours each, all shifts, the first 4 hours left out). *Perfect* ones come for everything a camera
can see, once it is 40 % developed:

| | Good pens an hour | Stops an hour |
| --- | --- | --- |
| No early signs at all (`INCIDENTS=off`) | 859 | 4.1 |
| With them, and perfect warnings | 820 | 4.5 |
| Perfect ones, and 2 false ones an hour | 811 | 4.1 |
| Perfect ones, and 4 false ones an hour | 792 | 4.0 |
| Perfect ones, and 8 false ones an hour | 783 | 3.8 |
| **No warnings** | **768** | **6.0** |
| Only false ones, 4 an hour | 750 | 5.7 |

The runs differ by some 15 pens an hour from each other, so small differences mean little. Roughly, a false warning costs 4–5 pens, and a stop
that is averted saves about 20. Stops last 2–2½ minutes on average, most of them 1–4. About half of them have a cause that a camera sees
first. No warning helps against the rest.

### Harmless oddities

A real line also has things that look unusual and lead to nothing, and a detector that flags them raises a
false alarm. So there are some here too (`src/sim/oddities.ts`):

| What the camera sees | How it comes about | Until |
| --- | --- | --- |
| A screwdriver, spanner or hex keys on a deck | Left behind after a repair or service | Someone working there takes it along |
| A cloth on a deck | Left behind after cleaning | The same |
| A strip of coloured tape on a gantry | Put there during a repair or service | The next service |
| A hand print on the glass of a guard door | Whoever shut the door | The next cleaning |
| Housings in a slightly different shade | A batch of 120–300 from another moulding, about every 3 hours | The last one has been collected (or rejected) |

Nothing appears out of nowhere: tools, cloths, tape and hand prints are left by an operator as they shut a
door they have worked at. The machines' decks also get dusty between cleanings, which is normal too.

An operator who is warned of one takes it along (tape and housings they leave alone) and answers *nothing found*, and what it
was. Each of those visits costs output, because the machine stands still while the door is open.

They go in the same log as the early signs, marked `harmless` and with ids of their own. Leave those lines
out when you count what a detector should have found, and use them to explain its false alarms:

```json
{"harmless":true,"event":"start","time":"2026-12-02T11:31:07.410Z","id":4,"kind":"tool","station":"EM40","door":"DOOR5"}
{"harmless":true,"event":"end","time":"2026-12-02T12:02:55.120Z","id":4,"kind":"tool","station":"EM40","door":"DOOR5","after":1907.7,"how":"tidied"}
```

`ODDITIES=off` or the panel turns them off, and you can also inject one in view of a camera
(`{ "type": "oddity", "kind": "tape", "station": "EM40" }`, `{ "type": "oddities", "natural": false }`).

## Cleaning and maintenance

As the line runs, each machine gets dirty and worn (`src/sim/upkeep.ts`), and both make stops more likely:

| | What you see | What it does | Full after | Put right by |
| --- | --- | --- | --- | --- |
| Dirt | Dust and crumbs on the deck | Feeders, the housing dial and the orienter jam more | About 8 hours of running (5–13) | Cleaning, 45–75 s |
| Wear | Nothing | Robots fail more, presses overload more | 24 hours of running | Service, 90–150 s |

Both also bring on the [early signs](#early-signs-of-a-stop) sooner. A freshly cleaned and serviced machine fails about
half as often as usual, a neglected one two and a half times as often.

The work is done behind the open guard door, so everything there stands still meanwhile. That is the
choice: stop now for a minute or two, or run on and risk a longer stop later.

- **Planned maintenance** (on by default) leaves it to the crew. They see to a machine when it is due, one at
  a time, when nothing else waits and someone stays free for the next stop. While the line stands still
  anyway, they also do what is due soon. Each shift has its own idea of *due* (`STYLE` in `src/sim/people.ts`): the
  day shift services early and lets the dirt wait, and the night shift does it the other way round.
- **By hand:** the **Cleaning and service** panel shows how dirty and worn each machine is, with buttons to have
  it done now. Over the WebSocket: `{ "type": "maintain", "door": "DOOR3", "job": "clean" }` (or `"service"`), and
  `{ "type": "maintenance", "planned": false }`.
- **How it is done:** an operator takes the bucket or the toolbox from the rack by the end of the aisle, carries it to
  the machine, opens the door and gets to work, and puts the kit back after. A stop goes first: one behind the same
  door at once, and one elsewhere if nobody else is free. They come back and finish later.
- **What they find:** a service also puts right the early signs at that machine, and a cleaning sweeps up the shavings
  at a press, before they have stopped anything.
- **CATCH.AI:** the machine's guard door reports *Cleaning Started*, *Cleaning Done*, *Service Started* and
  *Service Done*, so planned stops can be told from the others. Dirt and wear themselves aren't measured by
  anything on the line. The dirt shows on camera.

In simulation (three runs of 28 hours each, all shifts, the first 4 hours left out):

| | Good pens an hour | Stops an hour | Cleaned / serviced an hour |
| --- | --- | --- | --- |
| Planned maintenance (as it comes) | 768 | 6.0 | 2.0 / 0.7 |
| None (`MAINTENANCE=off`) | 547 | 13.7 | – |
| Three times as often as it's due | 763 | 4.6 | 5.8 / 2.1 |

So doing it much more often than it's due avoids some stops, but gains nothing: the machines stand still for that instead.

## People and shifts

The operators are part of the simulation (`src/sim/people.ts`), so every browser and camera sees
the same person in the same place. Nobody appears or disappears in view: people come and go
through the airlock door in the back left corner, and only when it is shut behind them.

| Shift | Hours | Crew |
| --- | --- | --- |
| Day | 06–14 | 3 |
| Evening | 14–22 | 3 |
| Night | 22–06 | 2 |

- **In between:** each shift works in its own way (`STYLE` in `src/sim/people.ts`). The **day** shift
  mostly sits at the computers, works at the test bench or is out of the hall on an errand, and
  rarely walks the line. The **evening** shift does some of each. The **night** shift mostly walks
  round the line and looks at the machines.
- **Finished trays:** once six trays are on the outfeed stack, someone collects them through the last guard
  door and carries them to the cart. A full cart is wheeled out through the airlock and comes back empty. If
  they are all busy for long, the stack fills up (12 trays) and the tray line waits.
- **Calls:** when a robot is down, a feeder jams, a mover sticks or something else raises an alarm, the operator who can
  be there first goes, opens the guard door, fixes it, shuts the door and has a last look. Someone
  at the computer or the test bench first has to leave what they're doing.
- **Handover:** the new crew comes in, the two shifts talk for a moment, and the old crew goes home.
  Anyone still at a station finishes there first.

Shifts go by the server's local time. Pick one under **Shift** in the panel (or with `SCENE_SHIFT`)
to see a handover now or to stay on one shift.

**Stops last until someone has fixed them** (`src/sim/repairs.ts`). A fault, jam or alarm has an
amount of work (45–200 s, `faults` in `src/sim/config.ts`; changing the label roll or refilling the trays 20–50 s), and it only goes down while an operator
works behind the open door (also during an E-stop). So a stop lasts longer the further away they
are, the more they are in the middle of something else, and the busier the crew is. Each operator
does one thing at a time, then takes the next call behind the same door, unless another has waited
more than 45 s. Otherwise the oldest call goes first. The panel and the labels say *operator called*
until someone is at work, and then count down the work left.

No downtime is set per shift: it follows from the above. In simulation (12 hours of each shift, 8–11
calls an hour) it took this long on average from a stop until someone was at work behind the door:

| Day | Evening | Night |
| --- | --- | --- |
| 20 s | 13 s | 11 s |

The night shift is quickest although there are only two of them, because they are already up and
near the machines. The repair itself takes the same work on every shift.

## Enclosure and guard doors

The whole line is enclosed: walls of sheet steel up to 60 cm above the tables and glass above, closed bays round the ends of the
loop and a clear roof (`src/view/enclosure.ts`). The station cameras, which look down at the decks from inside the loop, see steel
behind the machines rather than the hall beyond and whoever walks past. Each of the eight machines has a guard door with two sliding leaves
(`src/sim/guards.ts`), numbered in the direction the movers run from the infeed. Every time an
operator works on the line, one is opened and shut again.

- **Interlock:** while a door is open, the robots (and the housing dial, orienter, cup pushers,
  cartridge cell or tray line) behind it stand still, so fixing one thing also stops its neighbours. Their stations
  show *guard door open*. The belt, the part bowls and the cameras go on.
- **CATCH.AI:** each door is a device (`L07-UN01-DOOR1` … `L07-UN03-DOOR8`) with the Boolean property
  **Door Open** and the events **Door Opened** and **Door Closed** (which says how long it was open).
  All doors also report their state when reporting starts.

## How it fits together

```
 Node server (host, src/server)                     WebSocket /ws      Browser (any number)
┌──────────────────────────────────────────────┐    frames ~30 Hz    ┌───────────────────────────┐
│ Plant (truth) ◄─ sensors / actuators ─► PLC  │ ──────────────────► │ FrameBuffer → three.js     │
│  movers, belt, gates,              machine + │    events, status   │ view + HUD                 │
│  robots, cameras, feeders,         stations  │ ──────────────────► │                            │
│  sub-lines, tray, faults           → MES ──► CATCH.AI reporter     │ ◄── commands (start, …)    │
└──────────────────────────────────────────────┘ ◄────────────────── └───────────────────────────┘
```

- **The plant is the only truth.** The PLC changes it only through actuator fields (gates, robot jobs, camera triggers, RFID requests, belt) and reads it only through sensors and RFID tags. The view never changes it.
- **One line, many viewers.** The server runs a single simulation. A command from any browser is checked against the machine state and applied there. Everyone sees the result in the next frame, so all screens agree.
- **All state is plain JSON** (`src/sim/types.ts`), and viewers only see `Frame`/event/command messages (`src/sim/protocol.ts`).
- **Fixed time steps:** the plant steps every 1 ms and the PLC scans every 10 ms. The server drives it in real time.
- **Smooth rendering:** the browser renders about 150 ms behind the newest frame and interpolates, which hides network jitter.
- **Reproducible runs:** all randomness comes from seeded RNGs stored in the state (one for the line, one each for the operators, the visible incidents, the oddities and the upkeep, all from the sim seed). The shift goes by the clock unless it is fixed, and a different crew gives different stops.

### Protocol

JSON text messages over `ws(s)://<host>/ws` (types in `src/sim/protocol.ts`):

| Direction | Message | When |
| --- | --- | --- |
| server → browser | `frame` | On connect, then about 30 times a second: everything needed to draw the line and the HUD |
| server → browser | `events` | On connect (the last 200), then whatever happened since the last frame |
| server → browser | `catchai` | On connect, then every second: reporter status, or `null` when off |
| server → browser | `snapshot` | Reply to `snapshot`: the full simulation state (for debugging) |
| browser → server | `command` | Operator commands: start, stop, hold, speed, batch settings, fault injection |
| browser → server | `catchai` | Turn reporting on or off for the line |
| browser → server | `snapshot` | Ask for the full state |

The server validates every incoming message (`src/server/validate.ts`) and silently drops
anything malformed. If the connection drops, the browser shows **Offline** and reconnects with
backoff.

### `src/server` (Node: the host)

| File | Responsibility |
| --- | --- |
| `index.ts` | Entry point: env / `.env` files, dev (Vite middleware) or production (static files), shutdown |
| `host.ts` | `LineHost`: runs the simulation in real time, streams frames/events to viewers, owns the CATCH.AI reporter |
| `ws.ts` | WebSocket endpoint `/ws`: viewers, backpressure, pings, incoming messages |
| `validate.ts` | Checks every message from viewers against the protocol |
| `http.ts` | Static files (compression, caching), `/healthz`, or Vite's middleware in dev |
| `api.ts` | The VMS's API: stations and camera warnings (docs/VMS-API.md) |
| `cameras.ts` | RTSP camera streams: headless Chrome page and ffmpeg per camera, supervised |
| `mediamtx.ts` | The bundled MediaMTX: config, start, restart |

### `src/sim` (headless, no DOM, runs on the server)

| File | Responsibility |
| --- | --- |
| `config.ts` | Line layout, stations, timings, quality model, faults, batch settings |
| `types.ts` | Serializable state types |
| `simulation.ts` | `Simulation`: steps plant + PLC, applies commands, drains events |
| `plant.ts` | Movers on the belt, gates, RFID readers, cameras; sensor image for the PLC |
| `robot.ts` | Cartesian robots: job programs (prepick/place/pickMover/drop), axis motion, grip/release effects |
| `devices.ts` | Bowl feeders (with EM10's inline check), tray outfeed, random-failure helpers |
| `sublines.ts` | EM13 spring base orienter and the distribution conveyor to EM14A–D |
| `dial.ts` | The housing dial: EM30 load, EM31 label, EM32 label check |
| `cartridges.ts` | Nests of 160, EM00 de-nesting into collets, the collet loop to EM41 |
| `snap.ts` | EM40's snap curve and judging it |
| `assembly.ts` | Physical effect of placing parts and of inspecting (true quality + sensor noise) |
| `plc.ts` | PLC scan: machine states, batch run-out, fault reporting, station state machines |
| `commands.ts` | Operator commands and which machine states accept them |
| `incidents.ts` | Early signs of a stop: what develops or is out of place, what it stops, and putting it right in time |
| `warnings.ts` | The VMS's warnings: the lamps, who notices them, what comes of it and the operator's answer |
| `oddities.ts` | What looks unusual but leads to nothing, and who leaves it there |
| `upkeep.ts` | Dirt and wear, what they make more likely, and cleaning and servicing |
| `people.ts` | The operators: shifts and how each works, handover, calls, the airlock and guard doors |
| `guards.ts` | The enclosure's guard doors, which equipment is behind which, and the HMIs |
| `floor.ts`, `cells.ts` | Floor plan: airlock, chairs, desk, test bench, cart, kit rack, walkways and the way between places; the machine bases |
| `repairs.ts` | Works off robot faults, jams and alarms while an operator is at them |
| `records.ts` | Finished cycle → new tag + MES records + counters |
| `machine.ts` | Small shared helpers (events, machine state, batches, ids) |
| `frame.ts` | State → `Frame` for rendering |
| `protocol.ts` / `client.ts` | The messages, and the browser's WebSocket client (reconnects with backoff) |
| `layout.ts`, `track.ts`, `tags.ts`, `gs1.ts`, `rng.ts` | Geometry, loop path, tag helpers, GS1 identifiers, seeded RNG |

The browser uses only the config, geometry, protocol types and the command table from here.

### `src/view` (three.js, browser)

| File | Responsibility |
| --- | --- |
| `interp.ts` | Buffers frames, renders ~150 ms in the past and interpolates |
| `line.ts` | Table, belt, movers and stations |
| `station.ts` | One station: gate pin, stack light, label and its equipment |
| `devices.ts` | Robot, camera, feeder, tray, bin and scrap views |
| `sublines.ts` | Spring base line (EM13, conveyor, cups), housing dial, cartridge cell (nests, EM00, collets) |
| `movers.ts` | Movers with printed numbers, pen assemblies, parts held by grippers |
| `build.ts`, `stage.ts`, `models.ts`, `textures.ts` | Materials and geometry helpers, renderer/camera/lights, glTF loading, canvas textures (numbers, DataMatrix) |
| `hud.ts` | HTML controls, KPIs, batch panel, fault injection, event log, mover inspector, connection state |
| `cameras.ts`, `monitor.ts` | Fixed monitoring cameras; camera selector, keys, auto-hide and camera label |
| `cameramounts.ts` | The station cameras' mounts (camera, ball head, post, cable), each hidden from its own view |
| `capture.ts` | Capture mode for the RTSP streams: fixed-rate rendering, optional timestamp, MediaRecorder |
| `camerafx.ts` | Camera realism: mount offset and shake, lens, motion blur, flicker, gain and sensor noise |
| `scene.ts` | Per-run variety from the scene seed: lighting presets, mover wear |
| `people.ts` | Draws the operators: walking, reading the handheld HMI, at the HMIs, working, wiping, carrying, sitting, typing |
| `hmi.ts` | The two HMIs: the screen and the lamp |
| `enclosure.ts` | Walls, end bays and roof round the line, and the sliding guard doors |
| `furniture.ts` | The swivel chairs, the desk with its computers, the test bench, the tray cart and the rack with the kits |
| `hall.ts` | The hall: walls, floor and the airlock door |
| `incidents.ts` | Draws what is out of place, and what that does to a mover |
| `oddities.ts` | Draws tools, cloths, tape and hand prints left behind, and the dirt on the decks |
| `wear.ts` | Draws what develops on the machines: hose, oil, shavings, label liner, belt splice |

### `src/catchai` (reporting, runs on the server)

| File | Responsibility |
| --- | --- |
| `catalogue.ts` | The line as CATCH.AI sees it: devices, processes, properties, events, item view |
| `setup.ts` | Creates what's missing before data is sent; finds our property/event keys and the scoped id base |
| `mapper.ts` | Sim events → `ItemProcessed` / `ItemsMerged` / device data / batch periods |
| `reporter.ts` | Queue, ordering, bulk sends, retries |
| `api.ts`, `types.ts` | fetch wrapper and the REST contracts |

To report, put the API key in `.env.local` (git-ignored), or set it in the environment:

```sh
CATCHAI_API_KEY=...
# CATCHAI_URL=https://...   optional, defaults to the demo server
```

The server calls CATCH.AI directly, so the key never reaches a browser. With a key, reporting is
on from startup. The **CATCH.AI** button in the top bar turns it on/off for the line, so every
viewer sees the change. The setting resets when the server restarts. See
[docs/PLAN.md §10d](docs/PLAN.md).

When reporting isn't getting through, the chip shows a short reason, and an alert under the top
bar explains what's wrong and what to check:

| Reason | Shown as | Typical cause |
| --- | --- | --- |
| No API key on the server | *not configured* | `CATCHAI_API_KEY` missing; nothing is sent |
| No answer (DNS, refused, timeout after 30 s, TLS) | *no connection* | Network, firewall/proxy, wrong `CATCHAI_URL` |
| 401 / 403 | *key rejected* | Wrong or revoked key |
| 5xx, 429, 408 | *server error* | CATCH.AI down or overloaded, usually temporary |
| Other 4xx during setup | *setup failed* | See the server log |

While it's failing, the server keeps the data and retries with backoff (up to 30 s apart). The
alert shows how many records are waiting and when the next retry is. The data is sent when the
connection is back, and only the oldest data is dropped if more than 100,000 records pile up.
The server log has one line when a problem starts or changes, and one when it's resolved.

## 3D models

Parts, movers and the camera mount are generated by Blender scripts, so they're reproducible
(shared helpers are in `tools/blender/common.py`):

```sh
blender -b -P tools/blender/parts.py -- public --no-render          # parts and movers: public/models/*.glb
blender -b -P tools/blender/camera_mount.py -- public --no-render   # public/models/camera_mount.glb
```

Leave out `--no-render` and give another output directory (e.g. `/tmp/pv`) to also get preview renders.

Belts, frames, robots and feeders are built procedurally in `src/view`.
