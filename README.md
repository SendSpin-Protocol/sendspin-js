# sendspin-js

[![npm](https://img.shields.io/npm/v/@sendspin/sendspin-js.svg)](https://www.npmjs.com/package/@sendspin/sendspin-js)

TypeScript client library implementing the [Sendspin Protocol](https://www.sendspin-audio.com) for clock-synchronized audio streaming.

See the SDK website to see Sendspin JS in action: https://sendspin.github.io/sendspin-js/

[![A project from the Open Home Foundation](https://www.openhomefoundation.org/badges/ohf-project.png)](https://www.openhomefoundation.org/)

## Example

```typescript
import { SendspinPlayer } from '@sendspin/sendspin-js';

const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  clientName: 'My Web Player',  // This and the next three are cut to 64 bytes of UTF-8
  productName: 'My App',
  manufacturer: 'My Company',
  softwareVersion: '1.2.0',
  // Optional: "sync" (default), "quality" (no pitch shifts; not recommended for bad networks),
  // or "quality-local" (best for unsynced playback, makes the player non-compliant with the Sendspin spec)
  correctionMode: 'sync',
  onStateChange: (state) => {
    // Local player state
    console.log('Playing:', state.isPlaying);
    console.log('Volume:', state.volume, 'Muted:', state.muted);

    // Server state (metadata, controller info)
    if (state.serverState?.metadata) {
      const meta = state.serverState.metadata;
      console.log('Track:', meta.title, '-', meta.artist);
      console.log('Album:', meta.album, 'by', meta.album_artist, '#', meta.track);
    }
    if (state.serverState?.controller) {
      const ctrl = state.serverState.controller;
      console.log('Commands:', ctrl.supported_commands);
      console.log('Repeat:', ctrl.repeat, 'Shuffle:', ctrl.shuffle);
    }

    // Group state (playback state, group info)
    if (state.groupState) {
      console.log('Group:', state.groupState.group_name);
      console.log('Playback:', state.groupState.playback_state);
    }
  }
});

const connectButton = document.querySelector<HTMLButtonElement>('#connect')!;
connectButton.addEventListener('click', async () => {
  // Keep this as the first awaited work in the click/tap handler.
  await player.unlock();
  await player.connect();
});

// Local volume control (affects this player only). The SDK saves volume and
// mute through `storage` (localStorage by default) and restores them on load.
player.setVolume(80);
player.setMuted(false);

// Send commands to server (controls the source). Each must be listed in
// the latest controller state's supported_commands, otherwise this throws.
player.sendCommand('play');
player.sendCommand('pause');
player.sendCommand('stop');
player.sendCommand('next');
player.sendCommand('previous');
player.sendCommand('volume', { volume: 50 });
player.sendCommand('mute', { mute: true });
player.sendCommand('shuffle');
player.sendCommand('unshuffle');
player.sendCommand('repeat_off');
player.sendCommand('repeat_one');
player.sendCommand('repeat_all');
player.sendCommand('switch');  // Switch group
player.sendCommand('seek', { position_ms: 90_000 });  // Clamped to 0 through seek_max_ms
player.sendCommand('seek_relative', { offset_ms: -10_000 });

// Leave the current group, for example while the device plays other audio
player.leaveGroup();

// Disconnect with reason (optional, defaults to 'user_request')
player.disconnect('user_request');

// Release the audio output when you no longer need the player
player.destroy();
```

Call `unlock()` directly from a click or tap handler, before any other awaited
work, so the browser can initialize or resume audio during the user gesture.

Keep one player for repeated stops and starts, and call `destroy()` only when
you drop it. A player dropped after `disconnect()` keeps its audio output open.

## Advanced configuration

### Connecting to a discovered server

The SDK doesn't discover servers. An app that finds one over mDNS
(`_sendspin-server._tcp`) builds `url` from the discovered address, port and
the TXT record's `path`. The spec requires plain `ws://` for these addresses.

```typescript
const player = new SendspinPlayer({
  url: 'ws://192.168.1.20:8927/sendspin',
  clientName: 'My Player',
});
```

### Bring your own WebSocket

Provide an already-open (or CONNECTING) `WebSocket` via `webSocket` to let the
player adopt it instead of creating a new one. Useful when the connection is
managed by a surrounding app framework. Auto-reconnect is disabled for adopted
sockets.

```typescript
const ws = new WebSocket('ws://your-server:8095/sendspin');
const player = new SendspinPlayer({
  clientName: 'My Player',
  webSocket: ws,
});
await player.unlock();
await player.connect();
```

### Reconnect behavior

Built-in auto-reconnect uses exponential backoff (1s → 15s, unlimited
attempts). Override the bounds, cap the retry count, or hook callbacks to
drive UI and fatal-error paths via `reconnect`.

```typescript
const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  reconnect: {
    baseDelayMs: 1000,
    maxDelayMs: 15000,
    maxAttempts: 7,
    onReconnecting: (attempt) => console.log(`Reconnecting (attempt ${attempt})`),
    onReconnected: () => console.log('Reconnected'),
    onExhausted: () => console.log('Giving up'),
  },
});
```

Reconnection only applies to connections opened via `url`; adopted
sockets (`webSocket`) never auto-reconnect.

### Hardware volume

Set `useHardwareVolume` when the device applies volume itself (a TV, a Cast
device). The SDK then passes server volume and mute commands to
`onVolumeCommand` and reports the device volume from `getExternalVolume`. When
the device volume changes through its own controls, call `setVolume` and
`setMuted` so the server learns of it right away.

```typescript
const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  useHardwareVolume: true,
  onVolumeCommand: (volume, muted) => device.setVolume(volume, muted),
  getExternalVolume: () => ({ volume: device.volume, muted: device.muted }),
});

device.onVolumeChange = () => {
  player.setVolume(device.volume);
  player.setMuted(device.muted);
};
```

### Tuning correction thresholds

Override the per-mode thresholds that control when/how the scheduler corrects
drift. Unspecified fields keep their defaults.

```typescript
const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  correctionMode: 'sync',
  correctionThresholds: {
    sync: {
      resyncAboveMs: 400,   // tolerate more drift before hard resync
      deadbandBelowMs: 2,   // ignore errors under 2ms
    },
  },
});
```

### Buffer timing

Report the startup lead time and ongoing jitter buffer the player needs to the
server via `client/state`. Lower values mean lower latency at the risk of
underruns. Defaults are `requiredLeadTimeMs: 250` and `minBufferMs: 250`.
`requiredLeadTimeMs` is a minimum. Audio already handed to the browser's output
still plays after a `stream/clear`, so `SendspinPlayer` reports at least the
output latency the browser reports, plus 50 ms for network and decoding time. A
rise has to hold for about 1 second first, and a drop for at least 5 seconds.
`useOutputLatencyCompensation: false` does not turn this off.

This only covers what the browser reports, which can be too little:

- Browsers without `outputLatency`, such as Safari before 18.4 and many older
  Cast and TV browsers. The player assumes 40 ms.
- Bluetooth on Android and iPhone.
- Privacy modes that return a fixed latency.
- An `audioElement` you pass on desktop, which buffers more audio and can play
  on another output than the `AudioContext`.

Set `requiredLeadTimeMs` high enough for these if your app supports them.

```typescript
const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  requiredLeadTimeMs: 250,  // startup warmup (codec init, decode, DAC)
  minBufferMs: 250,         // ongoing buffer to absorb network jitter
});
```

Both can be updated at runtime, e.g. after measuring real lead time post-warmup
or on a link-type change. Debounce updates so transient fluctuations don't churn
server-side timing.

```typescript
player.setRequiredLeadTimeMs(300);
player.setMinBufferMs(1500);
```

`minBufferMs` ranges 0-5000. A value outside that range throws a `RangeError`.

### Preferred format

`supportedFormats` lists the formats the player advertises to the server, in
priority order. It depends on the `codecs` option and on what the browser can
decode. Report one of them as preferred at runtime, and the server streams it
when it can, though it may still pick another advertised format, for example
to match a track's sample rate. Pass `null` to clear the preference.

```typescript
const flac = player.supportedFormats.find((format) => format.codec === 'flac');
if (flac) player.setPreferredFormat(flac);
```

### Encryption and pairing

Every connection is encrypted (Noise KKpsk2). By default the SDK connects
with an unpaired (Sentinel-PSK) identity; pair with a server to upgrade to a
trusted, per-server long-term PSK.

```typescript
const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  suite: 'chacha',            // "chacha" (default) or "aesgcm"
  unpairedAccess: true,       // admit unpaired playback; default true (see note below)
  longTermPsks: [
    { psk: 'base64url-psk', serverId: 'base64url-server-id' },
  ],
  onPairing: (event, detail) => {
    // event: "pending" | "started" | "finalized" | "aborted"
    // "pending" means the attempt is waiting for openPairingWindow().
    console.log('Pairing:', event, detail);
  },
  // Dynamic pairing: show the derived code to the operator (null = hide).
  // languages carries the operator's spoken-code preference, when the server sends one.
  // format is "digits" for a 6-digit code or "qr_code" for a pairing token to render as a QR code.
  onPairingCode: (code, languages, format) => showCodeDialog(code, languages, format),
  // Hide everything a server controls while true (see below).
  onOutputHold: (held) => document.body.classList.toggle('server-content-hidden', held),
  // Advertise "speaker" if the app can speak the code. `languages` says which language to use.
  pairingCodeOutChannels: ['display'],
  // Add "qr_code" if the app can render a QR code on its display.
  pairingCodeFormats: ['digits', 'qr_code'],
  // Or, for devices with no display or speaker: a fixed 8-digit code,
  // random and unique per device. Avoid setting both code methods.
  // staticPairingCode: deviceStaticCode,
  // Where the operator finds each secret, if you know. Any combination of
  // device | leaflet | operator. Omitted from client/hello when unset.
  // staticPairingCodeLocations: ['device', 'leaflet'],
});

await player.connect();
```

Unpaired playback authenticates with the well-known Sentinel PSK, so it is
exposed to an active man-in-the-middle. While it's on by default, you can set `unpairedAccess: false` to require pairing before any playback.

The SDK supports all three pairing methods from the spec:

- **Pairing PSK** (always available): transfer the client-bound pairing token.
- **Dynamic pairing code** (enabled by `onPairingCode`): the server starts
  pairing and the operator opens a pairing window on this device. The SDK then
  derives a one-time code and passes it to `onPairingCode` for display, and the
  operator enters it into the server. After a wrong entry the
  SDK asks the server for another round and passes the same code again. With
  `qr_code` in `pairingCodeFormats` the server may instead ask for a QR code:
  the SDK then passes a version 1 pairing token, which the app renders as a QR
  code with a library of its choice.
- **Static pairing code** (enabled by `staticPairingCode`): the operator enters
  this device's fixed 8-digit code into the server and opens a pairing window
  on this device.

Both code methods wait for a **pairing window**, which `openPairingWindow()`
opens. Until then the SDK withholds `client/pair-init`, signals
`client/pair-pending` and fires `onPairing("pending")`, so the app can ask the
operator to press its pairing button. Call `openPairingWindow()` only on a
deliberate action on the device, never on page load or from `onPairing`, since
the window is what keeps a server from starting code pairing by itself.

A window lasts 5 minutes and also closes on a completed pairing with a code,
`cancelPairing()` or `destroy()`. It survives a dropped connection. After 5
wrong static codes or 20 dynamic rounds without a correct code it admits no
more attempts, and pairing needs a new window. An attempt that is already
running may outlast its window.

With dynamic pairing codes, a server could present a false code as artwork, text
or audio. So while a window is open, or an attempt it admitted is running, the
SDK silences its own audio, also with `useHardwareVolume`, and calls
`onOutputHold(true)`. Until `onOutputHold(false)`, the app must hide everything
a server controls: artwork, titles, the group name, the stream format, lyrics,
visualizers, output of application roles and the system's media controls. An app
that plays the audio of a `SendspinCore` itself must silence that too. Playback
then comes back in sync. The hold can last several minutes, also after too many
wrong codes, so offer a button that calls `cancelPairing()`.

```typescript
console.log('Client ID:', player.clientId);              // 43-char base64url pubkey
console.log('Pairing token:', player.pairingToken);      // spec version 0

// Rotate the Pairing PSK (e.g. if the token may have leaked)
const newToken = player.rotatePairingPsk();

player.openPairingWindow();                      // operator gesture that admits code pairing
player.cancelPairing();                          // close the window and abort any attempt
```

Pairing requires a server speaking the current specification. A non-compliant
server announces the pairing method in a field this SDK no longer reads, so the
activation arrives without one and the client closes the connection as a
protocol error, logging the reason to the console.

`player.pairingToken` is the version 0 token defined by the current specification.
Identity and pairing persist in `storage` (defaults to `localStorage`). Without
it, `clientId`, the Pairing PSK and any paired server are kept in memory only,
so a reload needs a fresh pairing.

Apps that key their own state on the client id can read it before a player
exists. A player built afterwards on the same storage adopts this identity.

```typescript
import { loadSendspinClientIdentity } from '@sendspin/sendspin-js';

const { clientId, pairingToken } = loadSendspinClientIdentity();
```

### Core + scheduler as separate layers

Apps that need the decoded PCM stream (e.g. visualizers) can use
`SendspinCore` on its own and skip the playback layer. `SendspinCore` emits
`DecodedAudioChunk` events; `AudioScheduler` is the Web Audio consumer that
`SendspinPlayer` wires for you. With your own audio output, set
`requiredLeadTimeMs` to at least the audio your output buffers, since the spec
requires the reported lead time to cover what still plays after a
`stream/clear`.

```typescript
import { SendspinCore } from '@sendspin/sendspin-js';

const core = new SendspinCore({
  url: 'ws://your-server:8095/sendspin',
});

core.onAudioData = (chunk) => {
  // chunk.samples: Float32Array per channel
  // chunk.sampleRate, chunk.serverTimeUs, chunk.generation
};

await core.connect();
```

### Application-specific roles

Apps can add their own roles next to the built-in ones. A role's name starts
with `_` and carries a version. The full ID, such as `_example_display@v1`,
must be at most 64 bytes of ASCII 0x21-0x7e other than `"` and `\`, and
registering any other ID throws. Its messages use the name without the version
as their key, and its binary message IDs come from 192-255. The SDK advertises
the role, tracks whether the server activated it, and calls the role only while
it is active.

```typescript
import { SendspinPlayer, type ApplicationRoleSession } from '@sendspin/sendspin-js';

let display: ApplicationRoleSession | null = null;

const player = new SendspinPlayer({
  url: 'ws://your-server:8095/sendspin',
  applicationRoles: [
    {
      id: '_example_display@v1',
      support: { width: 128, height: 64 },  // client/hello "_example_display@v1_support"
      binaryMessageIds: [192],
      getState: () => ({ brightness: screen.brightness }),
      onActivate: (session) => (display = session),
      onDeactivate: () => {
        display = null;
        screen.clear();
      },
      onServerState: (state) => screen.showText(state),
      onBinaryMessage: (id, data) => screen.queueFrame(data),
    },
  ],
});

// Later, while the role is active
display?.sendCommand({ command: 'touch', x: 10, y: 20 });
display?.sendState();  // after screen.brightness changed
```

Support objects count toward the `client/hello` limits of 16384 bytes of UTF-8
JSON and 10 levels of nesting. The constructor throws a `RangeError` when the
hello would exceed either.

`getState` is read for every `client/state`, so keep it synchronous and cheap.
`onDeactivate` runs when the server removes the role or the connection closes:
stop all output and capture, clear buffers and drop the role's server state
there.

The session converts timestamps between the server clock and the local clock,
in microseconds of `performance.now()` (`computeClientTime`,
`computeServerTime`). Check `timeSyncInfo.synced` before relying on them.

A role can also stream to the server with `startClientStream` and
`endClientStream`. When the server removes a role whose stream to the server
is open, the SDK ends that stream for it.

An app can also add its own version of any role the spec defines, such as
`visualizer@_experimental`. Its version starts with `_`, and its support object
goes under `visualizer@_experimental_support`. Besides 192-255, it may use the
binary message IDs of its role:

| Role                              | Binary message IDs |
| --------------------------------- | ------------------ |
| `player`                          | 4-7                |
| `artwork`                         | 8-11               |
| `source`                          | 12-15              |
| `visualizer`                      | 16-20              |
| `controller`, `metadata`, `color` | none               |

The SDK implements `player`, `controller` and `metadata` itself. It advertises
a custom version of these ahead of the built-in one, so a server that
implements it activates it instead. While it is active, it receives that
role's messages and the built-in version stays inactive, so the SDK's own
handling of that role (such as `serverState.metadata` for `metadata`) stops.

Some roles depend on the connection's `'playback'` activity:

- A custom `player` or `visualizer` version receives no `stream/start` objects
  or binary messages without it. If the server drops it while the role's stream
  is active, the SDK calls `onStreamEnd`.
- A custom `source` version receives no `'start'` command and can't stream to
  the server without it. When the server drops it, the SDK ends an open stream
  to the server and calls `onStreamEnd`, or only `onDeactivate` if the server
  also removes the role. Stop capturing in both. The app must wait for a new
  `'start'` each time before it opens a stream, as the SDK doesn't check this.

## Local development

```
yarn dev-server
```

Then browse to http://localhost:6001

## Testing

The E2E tests run directly against
[aiosendspin](https://github.com/Sendspin/aiosendspin). Bootstrap the `.venv`
once:

```
./scripts/setup.sh
```

Then:

```
yarn test         # unit + E2E
yarn test:watch   # watch mode
```

To run a single suite, pass the path: `npx vitest run tests/unit` or
`npx vitest run tests/e2e`.
