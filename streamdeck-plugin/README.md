# SoundDeck Studio for Stream Deck

Play sounds, switch boards, and adjust your mix from a Stream Deck. You’ll need
Stream Deck 7.1 or later and SoundDeck Studio on the same computer. Virtual
Stream Deck supports all ten key actions. For **Volume dial**, use a Stream Deck +
or another device with a dial.

## Set up your first key

1. In SoundDeck Studio, open **Settings → External control** and turn on **Enable external control**.
2. Install the plugin from that section and confirm in Stream Deck.
3. In Stream Deck, drag **Play sound** from **SoundDeck Studio** onto a key.
4. Choose a board and a sound, then press the key.

The plugin connects automatically. If SoundDeck Studio is closed, the first
press launches it in the background. Press again after it connects to play the sound.

## Choose an action

| Action | What it does |
| --- | --- |
| **Play sound** | Plays the sound you chose, even when you switch boards. |
| **Stop all** | Stops all playing sounds. The key lights up during playback. |
| **Switch to board** | Opens a specific board. The key lights up when that board is active. |
| **Cycle boards** | Shows the current board’s name. Press to switch to the next board. |
| **Toggle setting** | Turns audio routing, noise suppression, echo cancellation, or hotkeys on or off. |
| **Board slot** | Plays the sound at a position on a board. |
| **Next page** and **Previous page** | Move through board slots on this device. The keys show the current page and dim at either end. |
| **Volume** | Raises or lowers the volume by 5% per press by default. Hold to repeat. |
| **Volume mute** | Mutes or unmutes without changing the volume. |
| **Volume dial** | Adjusts volume by 2% per tick by default. Press the dial or tap the touch strip to mute or unmute. |

**Play sound** and **Board slot** use each sound’s **Tap** or **Hold** setting.
For **Hold**, releasing the key or leaving the page ends that press. Two keys
can hold the same sound independently. Disconnecting releases all held sounds.

Volume actions let you adjust your mic and soundboard separately for headphones
and for the mix other apps hear. Set the step to 1–25% for keys or dials.
Changes in SoundDeck Studio appear on both.

In a multi-action, use **Play sound**. Slot and paging keys need a visible layout.
**Volume** changes the level once per step. For **Volume mute**, choose **Mute**
or **Unmute**.

## Fill a page with board slots

Add **Board slot** to each key you want to use. Leave **Auto (by position)** and
**Follow active board** selected. The keys fill from left to right, row by row,
skipping controls and fixed slots. With six auto slots, page 1 plays sounds 1–6
and page 2 plays sounds 7–12.

- To keep a key on one board, choose that board under **Board**.
- To keep a key at one position as you page, choose a number under **Slot**.
- To keep a key on one sound even if you reorder the board, use **Play sound**.

Each device tracks its own page across folders and profiles. Switching the active
board resets every device to page 1.

<details>
<summary>How mixed layouts work</summary>

Keys that follow the active board form one group. Keys pinned to each board form
a separate group, even when that board is active. Each group advances by its own
number of visible auto slots. Fixed slots never count toward page size.

The group with the most pages sets the page count for the device. Shorter groups
show blank keys on later pages. Blank keys do nothing. A missing board shows a warning.

If a layout has fewer pages, the device shows the last available page and remembers
the requested page. Restore the larger layout to return to it. Pressing either
paging key replaces the remembered page, even if the key is dimmed.

</details>

## Develop the plugin

From the repository root, install dependencies, build, validate, and run the tests.

```sh
pnpm install
pnpm run build:streamdeck
pnpm --filter @sounddeck/streamdeck-plugin validate
pnpm --filter @sounddeck/streamdeck-plugin test
```

The root `pnpm test` also runs the plugin tests. Link the build and watch for changes.

```sh
cd streamdeck-plugin
pnpm exec streamdeck dev
pnpm run link
pnpm watch
```

After each rebuild, run `pnpm run restart` in a second terminal in
`streamdeck-plugin/`. Start a development copy of SoundDeck Studio manually.
The plugin can launch a packaged app, but an Electron executable alone doesn’t
identify this repository’s entry point.

### Check the controls

Create a Virtual Stream Deck from the device selector and try these checks.

- Check artwork, titles, playback progress, and the active board. Export and reimport the same test board to check that sounds still match by title. Importing replaces the active board.
- Hold one sound on two keys. Release one, change pages, then disconnect and reconnect. Check release and fade-out each time.
- Mix auto slots, fixed slots, and controls. Pin a board, page through a large board, then switch boards. Check folders, profile pages, and a second device.
- Change a setting and mute audio from both the app and a key. Try volume taps, holds, and both mute states in a multi-action.
- Quit SoundDeck Studio and check that a key launches it without running the action.

On a physical dial, turn quickly in both directions, press and tap to mute, and
check the level after reconnecting. While offline, a press or tap can launch the
app. Turning the dial does nothing.

### Debugging

To inspect a visible property inspector, open <http://localhost:23654/>.
For Node debugging, set `Nodejs.Debug` to `"enabled"` in your local manifest,
run `pnpm watch` for source maps, and attach VS Code. Remove the debug setting
before building or packing for release. Production builds reject it.

The SDK keeps ten rotating log files and also writes to the debugger console.

| Platform | Log folder |
| --- | --- |
| macOS | `~/Library/Logs/SoundDeck Studio/streamdeck` |
| Windows | `%LOCALAPPDATA%/SoundDeck Studio/logs/streamdeck` |
| Linux | `$XDG_STATE_HOME/SoundDeck Studio/logs/streamdeck` (defaults to `~/.local/state/SoundDeck Studio/logs/streamdeck`) |

### Connection and packaging

The plugin reads the newest `external-control.json` in the `sounddeck-studio`
and `SoundDeck Studio` user data folders. It connects to `127.0.0.1` over one
WebSocket without an Origin header and checks the file again on each retry.
Use the standard user data folder for testing. The plugin ignores
`SOUNDDECK_USER_DATA`. Linux/OpenDeck support uses the XDG config folder and is
best effort.

Offline launch requires an absolute macOS `.app` or Windows `.exe` path.
Portable Windows builds save the path to the original launcher.

From the repository root, run `pnpm run pack:streamdeck` to create
`.streamDeckPlugin` files in `streamdeck-plugin/dist/`. The build embeds the root
app version and stamps a staged manifest. Stable releases use `x.y.z.99999` and
betas use `x.y.z.n`. The tracked manifest keeps its development placeholder.

For Marketplace builds, set `STREAMDECK_DISTRIBUTION=marketplace` when building
or packing. The default is `github`. The plugin reports this value in
`client.distribution` during the protocol 1 handshake. SoundDeck Studio offers
updates only to connected GitHub builds.

When upgrading the SDK, check the Rollup transforms that embed manifest metadata
and redirect logs. These let the plugin run without reading its manifest or
writing to its installation folder under Marketplace DRM.

Property inspectors work offline using [sdpi-components](https://sdpi-components.dev/docs/components/select)
v4.0.1 (commit `06185f14529f890a35cda283be1ec1b1445c7c58`). The plugin sends
library summaries and connection status to inspectors. Authentication tokens
stay out of the inspector and action settings.

See the [Elgato SDK](https://docs.elgato.com/streamdeck/sdk/) and
[CLI](https://docs.elgato.com/streamdeck/cli/intro) docs.

The [MIT license](LICENSE) covers this plugin. The app has its own license.
[Third-party licenses](com.sounddeck.studio.sdPlugin/ui/sdpi-components.LICENSE)
cover sdpi-components and Lit.
