# Camera warnings: what to build on the VMS side

For whoever (person or agent) makes the VMS warn the operators of the pen line. The line's side is
done: an HTTP API on the simulator's server (`src/server/api.ts`) and everything behind it. This page
is all you need. You don't have to read the simulator's code, and the VMS must not use anything else from it
(see [What not to use](#what-not-to-use)).

## What it is for

The VMS sees on its cameras what the line's sensors don't report and the operators overlook: a hose working
loose, oil under a robot, a part lying where it shouldn't. Left alone, that ends in a stop of some minutes.
The VMS can't repair anything, so it **warns**:

1. The VMS posts a warning: a command and a station, e.g. `check` `EM40`.
2. A yellow lamp blinks on the HMI on that side of the line (there are two).
3. An operator notices it (after some seconds or some minutes), walks over, reads the message and accepts it.
4. They open the guard door at the station and look. The robots behind it stand still meanwhile. (If it has been dealt with already, they just answer.)
5. They put right what they find, shut the door, walk back to the HMI and **answer** what they found.
6. The VMS reads the answer, so it knows whether the warning was right.

So every false warning costs output: the machine stands still for about 30–60 s while someone looks for nothing.
A right one costs about as much, but saves a stop of 1–5 minutes. In simulation one averted stop makes up for about
four false warnings. Warn when you are fairly sure, and once.

## Connecting

| | |
| --- | --- |
| Base URL | `http://<host of the simulator>:<port>`: port 5173 with `npm run dev`, 3000 with `npm start` (or `PORT`) |
| Key | Set `VMS_API_KEY=<any secret>` on the simulator (environment or `.env.local`), and the same in the VMS |
| Header on every request | `Authorization: Bearer <key>` |
| Bodies | JSON in UTF-8, both ways. What you send: at most 16 KB. Errors are `{"error": "what is wrong"}` |
| Times | ISO 8601 in UTC, by the simulator's clock. They are for display and for measuring how long things took; match answers to your own anomalies by `ref` or `id`, not by time |

Without `VMS_API_KEY` on the simulator every request gets `503`. Call it from the VMS's server, never from its web app:
the key must stay on the server, and the API sends no CORS headers.

## Endpoints

### `GET /api/stations`

What a warning can be about. Read it when configuring cameras, not for every warning.

```json
{
  "line": "L07",
  "mounting": "7-ra6805ab7",
  "stations": [
    { "id": "EM40", "name": "Mount housing", "door": "DOOR5", "machine": "Housing", "camera": "housing" },
    { "id": "EM31", "name": "Label assembly", "door": "DOOR5", "machine": "Housing", "camera": null }
  ],
  "cameras": [
    { "id": "housing", "title": "Housing · EM30–EM32 label dial, EM40 snap", "station": "EM40", "doors": ["DOOR5", "DOOR6"], "mask": "/api/cameras/housing/mask.png" }
  ]
}
```

`cameras[].id` is also the last part of the camera's RTSP path (`rtsp://<host>:18554/housing`), and `cameras[].station` the
station it looks at. That station is the right one to warn about unless you know better: the operator looks at everything
within about a metre of it, and at the rest of the machine behind the same door. `stations[].camera` is set only
for the station a camera is aimed at.

`cameras[].doors` are the guard doors the camera sees part of, the one in the middle of the picture first: an operator at any of them
may show up in it (see [`/api/line/state`](#get-apilinestate)). `cameras[].mask` is where its [mask](#get-apicamerasidmaskpng) is.

`mounting` names how the cameras hang. As long as it stays the same, so do the framing of every camera and the masks. When it changes
(the cameras have been moved, or the line was started with another scene seed), what you have learnt about the pictures no longer holds:
fetch the masks again, and record new footage of normal running. Store it with what you have learnt, and compare it when you connect.

### `POST /api/warnings`

```json
{ "command": "check", "station": "EM40", "message": "Air hose on the robot hangs lower than usual", "ref": "annotation-18231" }
```

| Field | | |
| --- | --- | --- |
| `command` | required | `check`: something looks wrong, go and look. `clean`: the machine looks dirty (dust and crumbs on the deck), clean it. There is no command to stop the line |
| `station` | required | An `id` from `/api/stations` |
| `message` | optional | At most 120 characters, on one line. The operator reads it on the HMI: say what is seen and where, in plain words |
| `ref` | optional | At most 200 characters, never shown to the operators. It comes back with the warning: put your anomaly's id here. It also makes it safe to send the same request again (below) |

Answers with the [warning](#a-warning):

| Status | Meaning | What to do |
| --- | --- | --- |
| `201` | Raised | Keep its `id` |
| `200` | Nothing new was raised. Either a warning with the same command and station is still open, or you have sent this very one before (the same command, station and `ref`), and it may even be closed. This is **that** warning, with its first `message` and `ref` | Link your anomaly to this `id`, and look at its `state` |
| `400`, `413` | Something is wrong with the request, or it is too big | Fix the code |
| `401` | Wrong or missing key | Fix the configuration. Don't retry |
| `422` | No such station | Fix the camera's configuration |
| `429` | 20 warnings are open already | Drop it, or try again in a minute |
| `503` | The API is off | As for `401` |

If the request times out or the server can't be reached, send the same again **with the same `ref`**: that never raises it twice.
(To warn again about something later on, use a new `ref`, e.g. `annotation-18231/2`.) Give up after a minute or so. A warning about what was seen ten minutes ago is of little use.

### `GET /api/warnings?after=<cursor>`

The warnings that have changed since the cursor (each once, as it is now), and the next cursor:

```json
{ "cursor": "mx7yqip4.5", "reset": false, "warnings": [ … ] }
```

This is how the VMS gets the answers. Ask every 2–5 s; leave `after` out the first time. Store the cursor together with what you
did with the warnings. `reset: true` means that your cursor is no good any more, because the line has been restarted since or more than 500 warnings
have been closed. You then get all the warnings that are kept. Any that you still have open and that isn't among them is lost: close it as *unknown*.

### `GET /api/warnings/{id}`

One warning. `404` if the line has been restarted, or 500 others have been closed since it was.

### `POST /api/warnings/{id}/cancel`

Withdraws a warning that nobody has accepted yet, e.g. because what it was about has gone, or a user has marked it as normal. No body.
Answers with the warning (`200`, also if it was withdrawn already), or `409` once an operator has accepted it: then leave it to them.

### `GET /api/line/state`

Whether the line runs, what each station is doing and which guard doors are open, as the line's PLC would give it to a VMS over OPC UA.
It is for not judging what can't be judged: a station that stands still, or whose door is open with someone at it, looks different
from one that works, and that is not an anomaly. It says what the PLC knows and nothing more: never why a station stands still,
nor anything the cameras might see.

```json
{
  "line": "L07",
  "state": "Execute",
  "running": true,
  "since": "2026-12-03T19:40:12.310Z",
  "stations": [{ "id": "EM40", "state": "doorOpen", "since": "2026-12-03T19:44:27.300Z", "door": "DOOR5" }],
  "doors": [{ "id": "DOOR5", "open": true, "since": "2026-12-03T19:44:27.300Z" }],
  "cursor": "mx7yqip4.212"
}
```

| Field | |
| --- | --- |
| `state` | The line's state, by the names of PackML: `Stopped`, `Starting`, `Execute`, `Completing`, `Complete`, `Stopping`, `Holding`, `Held`, `Aborted` (after an E-stop). New ones may be added |
| `running` | `state` is `Execute`. Only then is a picture of a working line to be expected |
| `since` | When it came to this state |
| `stations[].id` | The stations with a state of their own in the PLC: those of `/api/stations` where the movers stop on the belt. The rest of `/api/stations` (the dial EM30–EM32, EM00, EM10, EM13, EM61) are parts of a machine: go by its door |
| `stations[].state` | `running`: working, or between movers. `waiting`: for parts, or for room further on, for 2 s or more (it often waits a moment, which is part of running). `stopped`: the line isn't running here. `fault`: a robot has stopped with a fault. `doorOpen`: its guard door is open, so its robots stand still. New ones may be added: treat one you don't know as not running |
| `stations[].since` | When it came to this state. For `waiting`: when it began to wait, not 2 s later |
| `stations[].door` | The guard door in front of it, as in `/api/stations` |
| `doors[]` | Every guard door, `open` or shut, and `since` when; `since` is `null` for one that hasn't moved since the line was started |
| `cursor` | Where to follow the changes from (below) |

### `GET /api/line/events?after=<cursor>`

What of that has changed since the cursor, oldest first, and the next cursor. Rather than asking for the state again and again,
read it once and then follow this:

```json
{
  "cursor": "mx7yqip4.215",
  "reset": false,
  "events": [
    { "kind": "door", "id": "DOOR5", "open": false, "at": "2026-12-03T19:45:08.860Z" },
    { "kind": "station", "id": "EM40", "state": "running", "at": "2026-12-03T19:45:08.860Z" },
    { "kind": "line", "id": "L07", "state": "Held", "at": "2026-12-03T19:46:30.120Z" }
  ]
}
```

`kind` is `line`, `station` or `door`, and `id` the line's, station's or door's id. A door has `open`, the others `state`, with the same
values as in the state. `at` is when it happened (for `waiting`: when it began, so it can be up to 2 s earlier than the change before it).
In ordinary running there are a few a minute. The states are read every 10 ms, so one that lasts less than that (the line passing
through `Holding` on its way to `Held`, say) may not show.

Ask every 1–2 s, and leave `after` out the first time (or take the `cursor` of `/api/line/state`). A change reaches you at most that late,
so allow for it: e.g. don't judge a station for a couple of seconds after it has started again. `reset: true` means that your cursor is
no good any more, because the line has been restarted since or more than 2000 changes have happened: you then get all that are kept.
Read `/api/line/state` again then.

### `GET /api/cameras/{id}/mask.png`

Which parts of the camera's picture are not machine, as an engineer setting up the cameras would mark them once: a PNG of the
same size as the picture (1280 × 720), **white where there is no machine** (the hall, its floor, the walls and glass of the enclosure,
the HMIs) and black where there is (the machines' tables and what stands on them, the belt and the movers, wherever the robots move).
Leave the white out of the analysis. It lines up with the picture pixel for pixel, lens distortion included.

What comes and goes on the machine (dirt, things lying about, people's hands at an open door) is not in it: the machine under it stays black.
People pass in the white parts, and an open guard door shows the hall behind it; `/api/line/state` says which doors are open.

It is made for the current `mounting` from a minute of the line running (so that it covers where the robots move), one camera after
the other, starting a minute after the simulator has started: all five are ready after about six minutes of running. Until a mask is
ready the answer is `503` with `Retry-After: 60`: ask again then. Fetch it once per mounting and keep it, not for every frame.

## A warning

```json
{
  "id": "mx7yqip4-1",
  "command": "check",
  "station": "EM40",
  "message": "Air hose on the robot hangs lower than usual",
  "ref": "annotation-18231",
  "state": "closed",
  "result": "fixed",
  "note": "Air hose working loose on a robot",
  "door": "DOOR5",
  "hmi": "HMI1",
  "raisedAt": "2026-12-03T19:44:00.558Z",
  "acceptedAt": "2026-12-03T19:44:21.490Z",
  "startedAt": "2026-12-03T19:44:27.320Z",
  "closedAt": "2026-12-03T19:45:08.860Z",
  "workSeconds": 30.5
}
```

`id` is text, and unique also across restarts. `workSeconds` is how long someone worked on it behind the open door. `state` goes one way:

| `state` | |
| --- | --- |
| `raised` | The lamp blinks. Nobody has read it yet. This can take minutes: the day shift mostly sits with their backs to the line |
| `accepted` | An operator has read it and is seeing to it (`startedAt`: since when, behind the open door) |
| `closed` | Answered or withdrawn. `result` is set, and for an answer `note` too |

| `result` | What it means | What it says about the detection |
| --- | --- | --- |
| `fixed` | Something was wrong and is put right. `note` says what they found. For `clean`: it was dirty | **Right** |
| `nothingFound` | Nothing was wrong. `note` may name something harmless they saw, e.g. a cloth someone had left. For `clean`: it was clean enough | **Most likely a false alarm.** Not always: something very slight, or something on the belt that had gone by then, isn't found either |
| `stopped` | What it was about had already stopped the line when they got to it | **Right, but too late** |
| `cancelled` | The VMS withdrew it | Nothing |

`result`, `note` and `workSeconds` are `null` until it is closed. New values may be added to `result`: treat one you don't know as *unknown*.

## What to build

1. **Settings:** the base URL, the key and on/off, for the whole VMS. For each camera: the station id, chosen from `GET /api/stations`
   (suggest the one whose `cameras[].id` matches the camera's RTSP path), and whether it may warn. Off by default.
2. **Raising:** when an anomaly passes the rules below, post `check` with the camera's station. Put the anomaly's id in `ref`.
   Keep the warning's `id` with the anomaly.
3. **Following:** one background worker polls `GET /api/warnings?after=` and saves `state`, `result`, `note` and the times with the anomaly.
   It must survive restarts of both sides (cursor, `reset`).
4. **Showing:** on the anomaly: *warned 14:02 · accepted 14:03 · fixed: "Air hose working loose on a robot"*. And a list of open warnings
   with a button to withdraw those that are still `raised`. A user should also be able to warn by hand from the video: choose `check` or `clean`, and write the message.
5. **Learning from the answers** (this is the point of the whole thing):
   - `nothingFound` on a `check`: suggest to mark the anomaly as normal, so that the analyzers learn from it. **Let a user confirm it**; don't do it
     by itself, because the operators miss things too.
   - `fixed` and `stopped`: the anomaly is confirmed. Never use that footage as an example of normal. `note` is a good name for what it was.
   - Show per camera and analyzer how many were right, for nothing and too late. That says where the threshold should be.

### When to warn

- **Not at the first frame.** Most of what leads to a stop develops over 6–20 minutes, so there is time to be sure: let an anomaly last
  (say 10–20 s), and then warn at once. What lies loose on the belt is the exception, because it moves on: warn within a few seconds, if you are sure.
- **One warning per cause.** An anomaly that comes and goes at the same spot is the same one. The API only guards against two open at the same time.
- **Wait after an answer.** After `fixed` the picture changes; let the analyzer settle for a minute. After `nothingFound`, don't warn about the same spot
  again until it looks clearly worse, or a user has looked at it.
- **Don't warn of stops.** The line knows when it stands still, and an operator has been called already. The same goes for people in the picture,
  open guard doors, and machines that wait. [`/api/line/events`](#get-apilineeventsaftercursor) says which stations those are, and the
  [masks](#get-apicamerasidmaskpng) where in the picture people walk.
- **`clean`** is for a machine that is dirty, not for a thing that lies there. Once every few hours per machine is the most it makes sense.

### Where in the VMS repository

As of December 2026 (check that it still holds): analyzers report anomalies as `Annotation`s (`src/CIM.VMS.Contracts/Annotation.cs`,
`AnnotationService`), and marking one normal creates a `TrainingClip` with its `AnnotationId`, which the analyzers learn from.
So `ref` should be the `AnnotationId`, the worker a `BackgroundService` like `PublishService` with an `IHttpClientFactory` client, and a
confirmed `nothingFound` should go through the existing way of marking an annotation normal. The warning itself needs a table of its own,
linked to the annotation (which is optional, for warnings sent by hand). Follow that repository's `AGENTS.md`.

### What not to use

In a real factory the VMS would have the cameras, this API and nothing else. So keep to that:

- Not the simulator's WebSocket (`/ws`). It tells where every fault is, and takes commands.
- Not its incident log (`INCIDENT_LOG`), other than to measure afterwards how well the detectors did.

## Trying it out

Start the simulator without reporting to CATCH.AI, and without early signs or oddities coming by themselves (there are still ordinary stops now and then):

```sh
CATCHAI_API_KEY= CATCHAI_AUTH= VMS_API_KEY=test INCIDENTS=off ODDITIES=off SCENE_SHIFT=night npm run dev
```

```sh
api() { curl -s -H 'Authorization: Bearer test' -H 'Content-Type: application/json' "http://localhost:5173/api$1" "${@:2}"; echo; }
api /stations
api /warnings -d '{"command":"check","station":"EM40","message":"Hose hanging low"}'
api /warnings                                  # again and again: raised → accepted → closed
```

With the page open at `http://localhost:5173` you see the lamp blink and someone walk over. The panel **Camera warnings** shows the same warnings.
To get each answer:

| `result` | How |
| --- | --- |
| `nothingFound` | As above, with nothing wrong |
| `fixed` | **Early signs** panel: inject *Air hose working loose on a robot*, *Housing* camera, *3 min*. Warn about `EM40` after about a minute |
| `stopped` | The same with *1 min*, and the shift set to *day*: they are slow to notice. Or warn just before it stops |
| `cancelled` | Withdraw it while the lamp blinks |

It is done when:

- [ ] a wrong key, a wrong station and an unreachable simulator each give a clear message in the VMS, and don't disturb recording or analysis
- [ ] an anomaly that lasts raises one warning, not one per frame, and none when warnings are off for that camera
- [ ] each of the four results ends up on the right anomaly
- [ ] answers given while the VMS was down are picked up when it is back
- [ ] a restart of the simulator (`reset`) leaves no warning open for ever
- [ ] a request whose answer got lost is sent again with the same `ref`, and the operators are warned once
- [ ] `nothingFound` suggests marking it as normal, and doing so reaches the analyzers
- [ ] the key is never sent to the browser or logged
