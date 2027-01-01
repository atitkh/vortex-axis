# Axis client protocol, version 1

How a client talks to Axis. The TypeScript in `src/` is the definition; this page explains it. `schema/axis-protocol.v1.json` is the same definition as JSON Schema, generated for firmware and other non-TypeScript clients.

Status: version 1, in use by the server, the web client and the Waveshare firmware. A change visible on the wire needs a new version (see the end of this page).

## Transport

- A client pairs once over HTTP, then holds one WebSocket to `/v1/client`.
- **Text frames** are JSON control messages. Each is an object with a `t` field naming its type. Unknown types and unknown fields are rejected.
- **Binary frames** are raw audio. They carry no header: a binary frame belongs to the audio stream currently open in that direction. Only one stream is open per direction at a time.
- Keep-alive uses WebSocket ping and pong. There is no protocol-level heartbeat.

## Pairing

`POST /v1/pair` with a one-time code:

```json
{ "code": "483-221", "type": "esp32s3-speaker", "version": "0.1.0", "capabilities": ["mic", "speaker", "screen"] }
```

Axis replies with the client's identity. The token is shown once; the client stores it.

```json
{ "clientId": "c_desk", "token": "…", "name": "Desk speaker" }
```

A device that cannot follow a link takes the address and the code together as one **setup string**, `axis://host:port/code` (`axis+tls://` for an encrypted address). It is only a way to hand over those two values; pairing itself is the request above.

## Connecting

The first frame on every connection is `hello`. Axis answers `welcome`, then `settings` if the client's copy is out of date, then `status`.

```json
{ "t": "hello", "protocol": 1, "clientId": "c_desk", "token": "…", "type": "esp32s3-speaker",
  "version": "0.1.0", "capabilities": ["mic", "speaker", "screen"], "settingsVersion": 0, "maxFrameBytes": 4096 }
```

- `protocol` is the version the client speaks. Axis accepts the current version and the one before it. Anything else gets `error` with `unsupported_protocol` and the connection closes.
- `maxFrameBytes` is the largest binary frame the client can receive. Axis never sends a larger one. The default is 4096.
- `audioBufferMs` is how much audio the client can hold before playing it. Axis paces speech so it never runs further ahead of real time than this. The default is 2000.
- `version` is the firmware or app version without a leading "v".

## A voice turn

```
client                                   Axis
  │ wake {wakeId, score, level}  ───────▶ │   client is already buffering audio
  │ ◀─────── wake.result {granted:true}   │   after about 200 ms of arbitration
  │ audio.start {turnId, format, wakeId} ▶│
  │ <binary> <binary> …  ────────────────▶│   16 kHz, 16-bit, mono PCM
  │ audio.end {turnId, reason}  ─────────▶│
  │ ◀────── turn {state:"transcribing"}   │
  │ ◀────── transcript {text}             │
  │ ◀────── turn {state:"thinking"}       │
  │ ◀────── speak.start {turnId, format}  │
  │ ◀────── <binary> <binary> …           │   sentence by sentence, as it is synthesized
  │ ◀────── reply.text {text, final}      │   for clients with a screen
  │ ◀────── speak.end {turnId}            │
  │ playback {state:"finished"}  ────────▶│   the client has actually stopped playing
  │ ◀────── turn {state:"idle"}           │
```

- A client that receives `wake.result` with `granted: false` discards its buffer and stays quiet.
- A client that is the only one online is granted immediately.
- A turn can also start without a wake: a button press sends `audio.start` directly, and a typed message sends `text`.
- `audio.start` may say what made the client listen, as `trigger`: `wake`, `tap`, `hold`, `follow_up` (listening on after an answer) or `question` (answering something Axis asked). It is optional and recorded with the turn; the one thing that depends on it is the length limit: a `hold` recording (a finger held down) may be 120 s, any other 30 s. A client that leaves it out is known to have heard the wake word when it sends a `wakeId`, and is otherwise just "spoken".
- `turnId` is chosen by the client. `wakeId` links the turn to the wake that began it.
- `transcript` and `reply.text` are sent only to clients with the `screen` capability. Each `reply.text` with `final: false` carries the next piece of the reply; the one with `final: true` carries the whole reply.
- A client without the `speaker` capability gets no `speak.*` frames, only text.

A client that cannot make sound at all reports `playback` with `blocked` instead of `started`. Axis then stops waiting and tells whoever asked that the words were not heard.

## Stopping

- The user taps, presses a button or repeats the wake word: the client sends `interrupt`.
- Axis wants the client to go quiet (a newer turn, a stand-down): Axis sends `stop`.

Either way the client stops playback, drops buffered audio and reports `playback` with `stopped`.

## Agent-initiated output

- **Speech:** Axis sends `speak.start`, audio and `speak.end` with a fresh `turnId` and no preceding client input.
- **Questions:** Axis speaks the question as agent-initiated speech, then sends `ask` with up to six choices. A client with a screen offers the choices and replies with `answer` when one is picked. A client with a microphone also listens straight away: what is said goes up as an ordinary recording (`audio.start`, audio, `audio.end`) and Axis matches it to a choice, so the client does not need to. Typed `text` is taken the same way. With no choices the question is open and whatever is said or typed is the answer. Axis sends `ask.end` when the question is over, answered or not; the client then takes the choices away and drops a recording nobody has spoken into. A client also gives up on its own after `timeoutMs`.
- **Pictures:** a picture with nobody having asked (an agent's `show` tool, or the admin page) comes as `reply.image` or `image.start` with a `turnId` starting `say-` and `seconds`, how long to keep it up (1 to 300; without it the client keeps its own default, 30 s on boards). `image.clear` takes it down early: with `turnId` only that turn's picture, without any picture showing. Clients that do not know `image.clear` or `seconds` ignore them.
- **Updates:** the `command` `update` carries `version`, `size`, `md5` and `path`. The client answers `ok: true`, then fetches `path` from the same Axis address over HTTP with `Authorization: Bearer <its token>` and `X-Axis-Client: <its id>`, installs it and restarts. A client that cannot update itself answers `ok: false`.
- **Address:** the `command` `address` carries `url`, a new base address for the same Axis. The client checks that it answers, connects through it with its existing token, and returns to the old address by itself if that does not work.
- **Wake word:** the `command` `wake.model` tells a client with a microphone which wake word to listen with: `id` (empty for the one built into its firmware), `name`, `md5`, `size`, `cutoff` (percent), `window` and `path`. A client already on it answers and does nothing. Otherwise it fetches `path` like a firmware file, with its own token, keeps the model and starts using it, restarting if it has to. A client with no wake word of its own answers `ok: false`.
- **Timers:** Axis keeps timers itself and announces them as speech. So a client can show a countdown, Axis sends the `command` `timer.next` with `label`, `ms` (time left on the timer due soonest; 0 when there is none) and `count`, on connect and whenever any timer changes. Every client with a screen is told, whichever client the timer was set on. A client that shows nothing answers `ok: false`.
- **Structured command arguments:** a `command` may carry `data`, any JSON, beside `params`, for arguments that are more than a few values. Only `desktop.steps` uses it.
- **Computers (experimental):** a client with the `desktop` capability is a computer running the desktop app. Axis sends it `desktop.look` (`scope` window, mouse or screen; `ocr`), answered in `command.result`'s `data`: `screen` {x, y, w, h} (the whole desktop, which starts left of or above 0 when a display sits there), `monitors` [{x, y, w, h, primary}], `mouse` {x, y}, `window` {title, app, x, y, w, h}, `elements` [{id, kind, name, value?, focused?, from?, x, y, w, h}] in screen pixels, `underMouse` (an element id) and `more` (how many were left out). `desktop.point` (`id` from the last look, or `x` and `y`; `text`; `seconds`) answers with `payload` {x, y, name?}; `desktop.hide` takes the pointer away. `desktop.click` (`id`, or `x` and `y`; `button` left, right or double) answers `payload` {x, y, how: invoked or mouse, name?}; `desktop.type` (`text`, at most 500 characters; `id`) answers {typed}; `desktop.keys` (`keys`, one combination such as ctrl+s) answers {pressed}. `desktop.find` (`name`, `kind`) answers `data` {matches: up to 5 elements with ids, window}; `click`, `point` and `type` also take `name` (and `kind`) instead of `id`. `desktop.open` (`app` or `url`), `desktop.switch` (`window`), `desktop.window` (`do`: minimize, maximize, restore, move; `window`; `display`), `desktop.desktop` (`go`: next, previous) and `desktop.wait` (`ms`). `desktop.steps` takes `data` {steps: [{action, ...}]}, at most 10, and answers `data` {steps: [{action, ok, error?, ...}], done, failed?, error?}. The app refuses everything that changes the screen while its `allowInput` setting is off, never types into a password field and never presses lock, sign-out, Task Manager or Alt+F4. `command.result` may carry `data`, any JSON, for a command whose answer is more than a few values.
- **Questions waiting elsewhere:** Axis sends every client with a screen the `command` `ask.waiting` with `elsewhere`, how many questions wait for the person that this client is not showing: open on another client, or an agent's question on no client at all. Sent on connect and whenever that number changes for the client; 0 means none. A board pulses its edges blue while it is above 0. A client that shows nothing answers `ok: false`.
- **What the agent is doing:** while a turn is `thinking`, Axis may send `turn` again with `doing`, the kind of work the agent has just picked up: one of `search`, `web`, `home`, `calendar`, `list`, `files`, `code`, `timer`, `message`, `memory`, `image`, `tool`; or why its run is held up, `compacting` (tidying its memory) or `retrying` (its provider failed); or `none` when it is neither any more. A client with a screen may show it (the face's icons, docs/face.md section 8) until the turn stops thinking; one that does not know a name ignores it.
- **Progress:** an agent can report on long work with the progress tool. Axis keeps the tasks in memory only and sends every client with a screen the `command` `progress.show` with the task reported on last: `title`, `note`, `done`, `total` (`done` -1 and `total` 0 when it has no steps), `state` (`running`, `blocked`, `done`) and `count` (0 when there is none), on connect and whenever a task changes. When the agent named the steps, `steps` carries them as one text, a step to a line, each led by how it stands: `x` done, `>` in hand, `-` still to come. With more than one task going, `count` says how many and `others` names the rest, a line each, led by `!` for one that waits for the person and a space otherwise ("!Report: needs you", " Backup 1/3"). `chime: true` is sent once, when the task has just finished and the client is not in its quiet hours: the client may mark it with a short sound. It is never spoken. A client that shows nothing answers `ok: false`.

## Settings

`settings` carries the full resolved set for this client, with the global, type and device layers already merged, plus a version number. Clients store the values and the version. A client that suspects it is stale sends `settings.get` with the version it has.

Values are flat: strings, numbers, booleans or null.

## Commands

`describe` (client to Axis, sent after `welcome`) says what the client offers the admin page: `settings` (key, label, kind `number`/`text`/`toggle`/`choice`, group, help, default, min, max, unit, step, options; `step` is optional, the steps an editor moves a number by, and a whole step means whole numbers only), `actions` (a `command` name, label, help, whether to confirm first) and `links` to pages the client serves itself, plus its `address`. Axis keeps the latest description per client type, so settings can be edited while a device is off, and checks values for those settings against it. Toggles are stored as 1 and 0. It is optional: a client that never sends it simply has no editor beyond Axis's own `location` and `voice`.

`command` asks the client to do something outside a turn, such as change volume, set a timer, report diagnostics or reboot. The client replies with `command.result` carrying the same `id`. A client that does not implement a command replies `ok: false`.

Command names and their parameters are not fixed in version 1. They are defined alongside the server.

## Health and errors

- `status` reports whether OpenClaw, speech recognition and speech synthesis are up, so a client can say or show which part is down. Axis sends it after `welcome` and whenever it changes.
- `error` reports a problem with a code from a closed list: `bad_message`, `unsupported_protocol`, `unauthorized`, `busy`, `upstream_down`, `timeout`, `not_supported`, `internal`. When `fatal` is true, Axis closes the connection next.
- `sense` lets a client report sensor readings as flat key-value pairs. The names Axis understands, with their units, are listed in `docs/client-guide.md` (section 11).

## Message list

Client to Axis: `hello`, `wake`, `audio.start`, `audio.end`, `text`, `interrupt`, `answer`, `playback`, `sense`, `ping`, `settings.get`, `command.result`, `describe`.

Axis to client: `welcome`, `settings`, `wake.result`, `turn`, `transcript`, `reply.text`, `reply.image`, `image.start`, `image.data`, `image.end`, `image.clear`, `speak.start`, `speak.end`, `ask`, `ask.end`, `stop`, `status`, `command`, `error`.

Field-level detail is in `src/messages.ts`.

## Working on the protocol

```bash
npm install            # from the repository root
npm test               # validates a sample of every message type
npm run typecheck
npm run schema --workspace protocol   # regenerates schema/axis-protocol.v1.json
```

Any change visible on the wire needs a new `PROTOCOL_VERSION` in `src/version.ts`, and the server must keep accepting the previous one. Regenerate and commit the schema file in the same change.
