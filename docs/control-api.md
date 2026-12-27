# External control API v1

In **Settings → External control**, turn on **Enable external control** and copy the token. The server stays off until you enable it. HTTP and WebSocket share `127.0.0.1:41730` by default. Settings lets you change the port and flags invalid or occupied ports.

**Regenerate** replaces the saved token and disconnects all WebSocket clients. **Allow connections from other devices** binds to `0.0.0.0` and sends the token and commands over the network without encryption.

## Discovery file

Read `<userData>/external-control.json` to discover the server. Change settings in SoundDeck. The app writes the file at startup and whenever these settings change. POSIX permissions are `0600`. Windows uses the user's application-data ACLs. The library and board exports exclude the token.

These paths assume the Electron application name `sounddeck-studio`.

| OS | File |
| --- | --- |
| macOS | `~/Library/Application Support/sounddeck-studio/external-control.json` |
| Windows | `%APPDATA%\sounddeck-studio\external-control.json` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/sounddeck-studio/external-control.json` |

The directory follows [Electron's userData application-name rules](https://www.electronjs.org/docs/latest/api/app#appgetpathname). A build using `SoundDeck Studio` as its application name uses that folder instead. Development can override the directory with `SOUNDDECK_USER_DATA`.

```json
{
  "enabled": false,
  "protocol": 1,
  "host": "127.0.0.1",
  "port": 41730,
  "token": "<32 random bytes, base64url>",
  "allowLan": false,
  "appVersion": "0.1.27-beta.7",
  "appPath": "/Applications/SoundDeck Studio.app"
}
```

- `appPath` points to the macOS `.app` bundle or Windows executable. Development builds use the Electron executable.
- `host` is the bind address. For `0.0.0.0`, connect to `127.0.0.1` locally or the computer's network address remotely.
- `enabled` records your preference. A port conflict can still prevent startup.

## Security and limits

Use a native client. The server rejects HTTP requests and WebSocket upgrades with any `Origin` header, even an empty value or `null`. Browser pages cannot connect. In local mode, `Host` must be exactly `127.0.0.1:<port>` or `localhost:<port>`.

Five failed attempts with nonempty credentials from one address trigger a **30-second cooldown** across both transports. Missing credentials and hello timeouts don't count.

| Resource | Limit |
| --- | --- |
| HTTP body or incoming WebSocket message | 64 KiB. WebSocket messages must be JSON text. |
| WebSocket sessions | 64, including unauthenticated clients |
| Unreleased presses | 4,096 |
| IDs, including press and command IDs | 1–128 letters, digits, `_`, or `-` |
| Titles | 1–256 UTF-16 code units |
| Pending WebSocket commands | 32 per authenticated session |
| Pending HTTP POST commands | 32 per address across all connections, including requests still sending their bodies |

The server rejects unknown commands, extra fields, and invalid argument types. No command accepts file paths.

At capacity, the server rejects new commands immediately with `busy`. WebSocket replies include the command ID and leave the session open. HTTP returns 503 with `{"ok":false,"code":"busy"}`. GET requests still work.

Completed, failed, and cancelled commands free their pending-command slots. A successful `sound.press` still counts toward the separate limit of 4,096 unreleased presses.

## WebSocket

Connect to `ws://127.0.0.1:41730/` and send a valid `hello` within **5 seconds**.

```json
{"type":"hello","protocol":1,"token":"YOUR_TOKEN","client":{"name":"My controller","version":"1.0"}}
```

Use the integer `1` for `protocol`. Settings displays the required client name (up to 128 characters) and version (up to 64). Strings cannot contain control characters.

The Stream Deck plugin includes its build source in the optional `client.distribution` field. Protocol 1 accepts `"github"` or `"marketplace"`.

```json
{"type":"hello","protocol":1,"token":"YOUR_TOKEN","client":{"name":"SoundDeck Stream Deck plugin","version":"0.1.27-beta.7","distribution":"github"}}
```

SoundDeck stores this field with the connected client and offers bundled plugin updates only to plugins reporting `"github"`. Older clients may omit the field. Neither a valid token nor an installed manifest identifies the source.

The server replies with a `welcome` message and a state snapshot.

```json
{
  "type": "welcome",
  "protocol": 1,
  "app": {
    "version": "0.1.27-beta.7"
  },
  "state": {
    "activeBoardId": "board-a",
    "playback": [],
    "library": {
      "activeBoardId": "board-a",
      "boards": []
    },
    "settings": {
      "micPassthrough": false,
      "soundboardToVirtualMic": false,
      "noiseSuppressionEnabled": false,
      "noiseSuppressionModel": "dfn3",
      "noiseSuppressionAttenuationDb": 100,
      "echoCancellationEnabled": false,
      "monitorToHeadphones": true,
      "hotkeysEnabled": true
    },
    "volumes": {
      "micVirtual": {
        "value": 1,
        "muted": false
      },
      "micMonitor": {
        "value": 1,
        "muted": false
      },
      "soundboardVirtual": {
        "value": 1,
        "muted": false
      },
      "soundboardMonitor": {
        "value": 1,
        "muted": false
      }
    }
  }
}
```

The snapshot includes the active board, playback, library, audio settings, and each bus's stored volume and mute state. A populated `library` looks like this.

```json
{
  "activeBoardId": "board-a",
  "boards": [
    {
      "id": "board-a",
      "name": "Main",
      "color": "#1db7a6",
      "sounds": [
        {
          "id": "sound-a",
          "title": "Airhorn",
          "color": "#1db7a6",
          "hasImage": true
        }
      ]
    }
  ]
}
```

### Commands

Send a correlation `id` and an `args` object with each command. Use `{}` when there are no arguments.

```json
{"type":"command","id":"c7","command":"sound.play","args":{"soundId":"sound-a","boardId":"board-a","title":"Airhorn"}}
```

The result echoes that ID on success or failure.

```jsonl
{"type":"result","id":"c7","ok":true}
{"type":"result","id":"c7","ok":false,"code":"not-found"}
```

While SoundDeck captures a hotkey, commands that change state return `busy` except for releases. If the renderer is absent, loading, or reloading, those commands return `unavailable`. Cached library and image queries still work.

| Command | Args | Result data |
| --- | --- | --- |
| `sound.play` | `soundId`, optional `boardId`, `title` | — |
| `sound.press` | `soundId`, `pressId`, optional `boardId`, `title` | — |
| `sound.release` | `pressId` | — |
| `sound.stop` | `soundId` | — |
| `playback.stopAll` | `{}` | — |
| `board.activate` | `boardId` | — |
| `board.cycle` | Optional `direction`: `1` (default) or `-1` | — |
| `library.get` | `{}` | Library summary in `data` |
| `sound.image` | `soundId` | `data: {"image":"data:image/png;base64,..."}`. Returns `image: null` without a custom image or `payload-too-large` above 8 MiB of encoded data |
| `setting.set` | `key`, `value` (see setting values below) | `data: {key,value}` |
| `setting.toggle` | `key` | `data: {key,value}` |
| `volume.set` | `bus`, `value`: number from 0 to 1 | `data: {bus,value,muted}` |
| `volume.adjust` | `bus`, `delta`: finite number | `data: {bus,value,muted}` |
| `volume.mute` | `bus`, optional `muted`: boolean | `data: {bus,value,muted}` |

### Results and timeouts

- `sound.play` and `sound.press` confirm the trigger action once audio routing settles. If SoundDeck confirms that a device change leaves the selected outputs ready and unchanged, commands can proceed before the full device scan. A successful result can arrive while audio is still playing. With no enabled output route, the result is `unavailable`. Other playback and board commands acknowledge dispatch.
- The renderer processes setting and volume commands one at a time in receipt order. A successful HTTP or WebSocket reply confirms the values applied in memory. Any change has been queued for saving. An unchanged value needs no new write. Replies normally wait for routing, including device refreshes and retries for preferred devices.
- The renderer must receive play, press, setting, and volume commands within **5 seconds**. Late commands return `unavailable` without taking effect.

App commands also have a **60-second deadline** from dispatch, including queue time. At the deadline SoundDeck requests cancellation and waits for the renderer to confirm the outcome. A renderer reset or loss fails pending requests.

| Situation | Outcome |
| --- | --- |
| Playback cancelled before starting by disconnect, stop, stop all, or timeout | `unavailable`. Playback stays cancelled even if decoding or routing finishes later. Stops leave later requests queued. |
| Hold released before playback starts | Success without starting a voice. If preparation hangs, the original deadline still returns `unavailable` and frees the sound's queue. The same deadline remains active after a disconnect or stop. |
| Setting or volume change cancelled before application | `unavailable`. Disconnecting cancels queued changes for that client. |
| Change applied but routing still pending at deadline | Success with the applied values. Routing may finish later. |

Disconnecting leaves active Tap sounds playing and releases held sounds. Applied changes stay queued even if the client disconnects.

### When settings and volumes reach disk

A reply can arrive before the disk write finishes. SoundDeck writes snapshots in order and can combine several changes into a single write of the latest state. For example, two successful volume adjustments can produce one write containing the final level.

If a background write fails, SoundDeck retries once unless a newer edit has already superseded it. A failed retry shows a warning in the app. The current values stay in memory and the earlier reply still stands.

On normal quit, SoundDeck flushes pending edits and waits for the save queue to finish. A crash, forced termination or write failure can leave the file behind the last acknowledged change.

### Library and sound lookup

Summaries preserve library order and cap JSON at 8 MiB. Board names and sound titles use up to 256 UTF-16 code units, colors up to 32, and IDs follow the 128-character limit. The full library stays in SoundDeck.

If you see `incomplete: true`, keep bindings for missing IDs and skip title lookup. The server also disables title fallback for incomplete summaries.

1. `sound.play` and `sound.press` look up `soundId` first.
2. If the ID is missing, the server uses the supplied `boardId` and `title` to find an exact match. This lets bindings survive a board import. The first match in board order wins. At the 256-code-unit truncation boundary, multiple matches return `not-found` to avoid playing the wrong clip.
3. If neither lookup succeeds, the result is `not-found`.

`sound.stop` stops every voice for the exact ID. `board.cycle` wraps in both directions.

### Press and release

Pair every `sound.press` with `sound.release`, including Tap sounds. For one-shot playback, use `sound.play`. It always uses Tap behavior.

- **Tap** uses the sound's retrigger setting. Release frees the press ID and lets playback continue.
- **Hold** starts a separate voice for each press and ignores the retrigger setting. If the sound is set to stop other sounds, it still does so. Loops continue while held. A matching release fades out only that voice. Releasing during queuing, routing, or decoding prevents playback.

Send both commands on the same WebSocket. Different sessions can reuse press IDs. Reusing an unreleased ID in one session returns `invalid-args`. Unknown or already released IDs succeed without effect.

`sound.stop` releases all presses for that sound. `playback.stopAll` releases every press. Disconnecting releases all presses for the session. Disabling or reconfiguring the listener, regenerating the token, or quitting SoundDeck releases outstanding presses.

```jsonl
{"type":"command","id":"down","command":"sound.press","args":{"soundId":"sound-a","pressId":"key-1"}}
{"type":"command","id":"up","command":"sound.release","args":{"pressId":"key-1"}}
```

### Settings and volume

Use `setting.set` or `setting.toggle` for `micPassthrough`, `soundboardToVirtualMic`, `noiseSuppressionEnabled`, `echoCancellationEnabled`, `monitorToHeadphones`, and `hotkeysEnabled`.

When `hotkeysEnabled` is `false`, only **Toggle hotkeys** stays active among keyboard and G-key shortcuts. Stream Deck and API commands still work.

Two settings accept only `setting.set` or HTTP `POST /v1/settings/{key}` with `{"value": ...}`. Both appear in snapshots and `settings.changed`.

| Key | Accepted values |
| --- | --- |
| `noiseSuppressionModel` | `"dfn3"` (default), `"dpdfnet2"`, `"fastenhancer-m"`, `"dpdfnet8"` |
| `noiseSuppressionAttenuationDb` | Integer 6–30 or `100` for Unlimited (default). Only DeepFilterNet 3 uses this limit. ONNX models run at full strength and preserve the saved limit. |

| Bus | App control |
| --- | --- |
| `micVirtual` | Microphone volume sent to other apps through Direct or a virtual mic |
| `micMonitor` | Microphone volume sent to headphones |
| `soundboardVirtual` | Soundboard volume sent to other apps through Direct or a virtual mic |
| `soundboardMonitor` | Soundboard volume sent to headphones |

`volume.adjust` adds `delta` and clamps the level to 0–1. `volume.set` rejects out-of-range values. Both commands unmute the bus, even with a zero delta.

Mute applies zero gain and preserves the stored level. Omit `muted` to toggle it. Changes update the UI and routing and use the same [background save](#when-settings-and-volumes-reach-disk) as in-app adjustments.

```jsonl
{"type":"command","id":"c8","command":"setting.toggle","args":{"key":"micPassthrough"}}
{"type":"result","id":"c8","ok":true,"data":{"key":"micPassthrough","value":true}}
{"type":"command","id":"c9","command":"volume.adjust","args":{"bus":"soundboardVirtual","delta":-0.05}}
{"type":"result","id":"c9","ok":true,"data":{"bus":"soundboardVirtual","value":0.95,"muted":false}}
```

### Events

Every authenticated WebSocket client receives events.

```jsonl
{"type":"event","event":"board.changed","data":{"activeBoardId":"board-b"}}
{"type":"event","event":"playback.changed","data":[{"soundId":"sound-a","startedAt":1700000000000,"duration":2.5,"loop":false}]}
```

| Event | `data` |
| --- | --- |
| `library.changed` | Full library summary. Image changes also trigger this event so clients can refresh cached images. |
| `board.changed` | `{activeBoardId}` |
| `playback.changed` | Array of `{soundId, startedAt, duration, loop}`. An empty array means playback stopped |
| `settings.changed` | Full audio settings object, matching snapshot `settings` |
| `volumes.changed` | Full object of the four buses, each `{value,muted}`, matching snapshot `volumes` |

API calls, UI changes, and library loads emit settings and volume events only when values change. Events can arrive before results. Match results by command ID.

Each playback entry represents one voice. Overlapping voices can share a sound ID. Use `startedAt` (epoch milliseconds) and `duration` (seconds after trimming, playback rate, and pitch adjustments) to show progress without polling. Live pitch changes adjust both fields to preserve progress. Loops repeat over that duration. Fade-out tails follow the app's stopped state.

## HTTP

Send `Authorization: Bearer <token>` with every request. GET returns the snapshot or library directly. POST returns `{ok:true}`, `{ok:true,data}` for settings, volumes, and presses, or `{ok:false,code}` for command failures. Omit the body when no arguments are required.

Send headers and body within 10 seconds. Once received, commands follow the [same operation deadline](#results-and-timeouts) as WebSocket commands. There is no socket inactivity timeout while playback or audio changes are pending. A timeout with `unavailable` returns HTTP 503.

| Method | Path | JSON body |
| --- | --- | --- |
| GET | `/v1/state` | — |
| GET | `/v1/library` | — |
| POST | `/v1/sounds/{id}/play` | Optional `{boardId,title}` fallback |
| POST | `/v1/sounds/{id}/press` | Optional `{boardId,title}` fallback. Returns `{ok:true,data:{pressId}}` |
| POST | `/v1/presses/{pressId}/release` | `{}` |
| POST | `/v1/sounds/{id}/stop` | `{}` |
| POST | `/v1/stop-all` | `{}` |
| POST | `/v1/boards/{id}/activate` | `{}` |
| POST | `/v1/boards/cycle` | Optional `{direction:1}` or `{direction:-1}` |
| POST | `/v1/settings/{key}` | `{value:...}` for the [setting](#settings-and-volume) or `{toggle:true}` for booleans |
| POST | `/v1/volumes/{bus}` | Exactly one of `{value:number}`, `{delta:number}`, `{muted:true}`, `{muted:false}`, or `{toggleMute:true}` |

Send exactly one field for settings and volumes. `toggle` and `toggleMute` accept only `true`. WebSocket validation and result types apply.

Use the server-generated `pressId` to release a press in a separate HTTP request. Closing the connection after receiving the response keeps the press active. Abandoning the response releases it immediately.

HTTP presses expire after **5 minutes**. Hold sounds fade out on release. Use WebSocket for longer holds or to release keys on disconnect. Release each press over the same transport that started it.

### Examples

Replace `sound-a` and `board-a` with IDs from your library.

```sh
TOKEN='paste-token-from-settings'
BASE='http://127.0.0.1:41730'
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/state"
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/library"
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/sounds/sound-a/play"
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/sounds/sound-a/press"
# Replace PRESS_ID with the press response's ID.
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/presses/PRESS_ID/release"
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/sounds/sound-a/stop"
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/stop-all"
curl -X POST -H "Authorization: Bearer $TOKEN" "$BASE/v1/boards/board-a/activate"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"direction":-1}' "$BASE/v1/boards/cycle"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"value":true}' "$BASE/v1/settings/micPassthrough"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"toggle":true}' "$BASE/v1/settings/monitorToHeadphones"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"value":0.75}' "$BASE/v1/volumes/soundboardVirtual"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"delta":-0.05}' "$BASE/v1/volumes/micMonitor"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"muted":true}' "$BASE/v1/volumes/micVirtual"
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"toggleMute":true}' "$BASE/v1/volumes/soundboardMonitor"
```

## Errors and versioning

Session and HTTP errors use `{type:"error",code,message,protocol:1}`. Authentication failure, malformed session messages, handshake timeout, and protocol mismatch close the WebSocket. Command failures return a `result` with the original ID. Invalid arguments leave the session open.

| Code | Meaning / HTTP status |
| --- | --- |
| `unauthorized` | Missing or invalid token / 401 |
| `forbidden` | Origin present or local Host invalid / 403 |
| `rate-limited` | Authentication cooldown / 429 |
| `disabled` | External control disabled / no listener, or 503 for an in-flight request |
| `protocol-mismatch` | Unsupported protocol or HTTP version / 400, server version included |
| `invalid-message` | Malformed WebSocket envelope, hello, binary or invalid JSON message |
| `invalid-args` | Invalid command arguments or HTTP JSON / 400 |
| `unknown-command` | Command not recognized |
| `not-found` | Sound, board or endpoint missing / 404 |
| `payload-too-large` | Body exceeds 64 KiB / 413. Oversized WebSocket frames close with code 1009. A `sound.image` response over 8 MiB leaves the session open. |
| `busy` | Hotkey capture active or limit reached for sessions, unreleased presses, or pending commands / 503 |
| `unavailable` | Renderer unavailable, no output route, cancellation, or timeout / 503 |
| `internal-error` | Command could not be dispatched / 500 |

The API can change. Additions keep the same integer protocol number. Breaking changes increment it. The server supports one version at a time, also shown in HTTP paths (`/v1`).

A mismatched integer in `hello` returns the server's `protocol` before field or credential validation. It doesn't count as a failed login. The [shared TypeScript definitions](../src/lib/controlProtocol.ts) have no Electron or React dependencies.
