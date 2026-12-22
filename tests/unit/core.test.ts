/**
 * Unit tests for SendspinCore behaviors that need no live connection:
 * the supported-command guard, the audio-before-format drop, and the
 * teardown paths (disconnect without a connection, resetPlaybackState).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SendspinCore } from "../../src/core/core";
import type { SendspinStorage, StreamFormat } from "../../src/types";

function makeStorage(): SendspinStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k)! : null),
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

const STATIC_DELAY_KEY = "sendspin-static-delay-ms-v2";

const PCM_FORMAT: StreamFormat = {
  codec: "pcm",
  sample_rate: 48000,
  channels: 2,
  bit_depth: 16,
};

// Capture control messages by replacing the transport's sendControl (the
// ProtocolHandler's sender), bypassing the not-ready guard for offline tests.
function spySend(core: SendspinCore): ReturnType<typeof vi.fn> {
  const send = vi.fn();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (core as any).transport.sendControl = send;
  return send;
}

// Force the transport into transport mode so disconnect() sends a goodbye.
function markTransportReady(core: SendspinCore): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (core as any).transport.state = "transport";
}

function activateController(core: SendspinCore): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (core as any).routeControl({
    type: "server/activate",
    payload: {
      activities: ["playback"],
      active_roles: ["controller@v1"],
    },
  });
}

// Activate the player role so client/state sends, dropping the initial state.
function activatePlayer(
  core: SendspinCore,
  send: ReturnType<typeof vi.fn>,
): void {
  core._timeFilter.update(0, 500, 1_000_000);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (core as any).routeControl({
    type: "server/activate",
    payload: {
      activities: ["playback"],
      active_roles: ["player@v1"],
    },
  });
  send.mockClear();
}

function seedController(core: SendspinCore, commands: string[]): void {
  core._stateManager.updateServerState({
    controller: {
      supported_commands: commands,
      volume: 50,
      muted: false,
      repeat: "off",
      shuffle: false,
    },
  });
}

function seedMetadata(
  core: SendspinCore,
  timestampUs: number,
  progress: {
    track_progress: number;
    track_duration: number;
    playback_speed: number;
  },
): void {
  core._stateManager.updateServerState({
    metadata: { timestamp: timestampUs, progress },
  });
}

describe("SendspinCore (offline)", () => {
  let core: SendspinCore;

  beforeEach(() => {
    core = new SendspinCore({ url: "ws://127.0.0.1:9" });
  });

  describe("sendCommand guard", () => {
    it("throws when the command is not in the server's supported list", () => {
      seedController(core, ["play"]);
      expect(() => core.sendCommand("pause", undefined)).toThrow(
        /not supported/,
      );
    });

    it("throws before the server reports its controller state", () => {
      expect(() => core.sendCommand("pause", undefined)).toThrow(
        /controller state/,
      );
    });

    it("throws once the transport closes, even with a previous controller state", () => {
      seedController(core, ["pause"]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (core as any).onTransportClose();
      expect(() => core.sendCommand("pause", undefined)).toThrow(
        /controller state/,
      );
    });

    it("throws on a NaN controller volume", () => {
      seedController(core, ["volume"]);
      expect(() => core.sendCommand("volume", { volume: NaN })).toThrow(
        RangeError,
      );
    });

    it("throws on a non-finite seek position or offset", () => {
      seedController(core, ["seek", "seek_relative"]);
      expect(() => core.sendCommand("seek", { position_ms: NaN })).toThrow(
        RangeError,
      );
      expect(() =>
        core.sendCommand("seek_relative", { offset_ms: Infinity }),
      ).toThrow(RangeError);
    });
  });

  describe("handleBinaryMessage", () => {
    afterEach(() => vi.restoreAllMocks());

    it("drops audio chunks that arrive before a stream format is set", () => {
      const onAudioData = vi.fn();
      core.onAudioData = onAudioData;

      const chunk = new Uint8Array(20);
      chunk[0] = 4;
      core.handleBinaryMessage(chunk.buffer);

      expect(onAudioData).not.toHaveBeenCalled();
    });

    it("closes the connection on an audio message shorter than 13 bytes, even with no player role active", () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = core as any;
      const close = vi.spyOn(internals.transport, "close");
      const decode = vi.spyOn(internals.decoder, "handleBinaryMessage");

      const chunk = new Uint8Array(12);
      chunk[0] = 4;
      internals.transport.cb.onBinaryMessage(chunk, 0);

      expect(close).toHaveBeenCalledOnce();
      expect(decode).not.toHaveBeenCalled();
    });

    it("drops a chunk still decoding when stream/clear arrives", async () => {
      const onAudioData = vi.fn();
      core.onAudioData = onAudioData;
      core._stateManager.currentStreamFormat = PCM_FORMAT;
      const chunk = (timestampUs: number) => {
        const data = new Uint8Array(9 + 4 * PCM_FORMAT.channels);
        data[0] = 4;
        new DataView(data.buffer).setBigInt64(1, BigInt(timestampUs));
        return data.buffer;
      };

      core.handleBinaryMessage(chunk(1000));
      core.handleStreamClear();
      core.handleBinaryMessage(chunk(2000));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(onAudioData).toHaveBeenCalledTimes(1);
      expect(onAudioData.mock.calls[0][0].serverTimeUs).toBe(2000);
    });

    it("emits audio on arrival, even late or before the clock syncs", async () => {
      const onAudioData = vi.fn();
      core.onAudioData = onAudioData;
      core._stateManager.currentStreamFormat = PCM_FORMAT;
      const chunk = (timestampUs: number) => {
        const data = new Uint8Array(13 + 4 * PCM_FORMAT.channels);
        data[0] = 4;
        new DataView(data.buffer).setBigInt64(1, BigInt(timestampUs));
        return data.buffer;
      };

      core.handleBinaryMessage(chunk(1000));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onAudioData).toHaveBeenCalledTimes(1);

      core._timeFilter.update(0, 500, 1_000_000);
      core.handleBinaryMessage(
        chunk(core.getCurrentServerTimeUs() - 1_000_000),
      );
      core.handleBinaryMessage(
        chunk(core.getCurrentServerTimeUs() + 60_000_000),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onAudioData).toHaveBeenCalledTimes(3);
    });

    it("keeps a decoding chunk before from_timestamp and drops one at or after it", async () => {
      const onAudioData = vi.fn();
      core.onAudioData = onAudioData;
      core._stateManager.currentStreamFormat = PCM_FORMAT;
      const chunk = (timestampUs: number, sample: number) => {
        const data = new Uint8Array(13 + 4 * PCM_FORMAT.channels);
        data[0] = 4;
        new DataView(data.buffer).setBigInt64(1, BigInt(timestampUs));
        new DataView(data.buffer).setInt16(13, sample, true);
        return data.buffer;
      };

      core.handleBinaryMessage(chunk(1000, 1));
      core.handleBinaryMessage(chunk(2000, 1));
      core.handleStreamClear(2000);
      core.handleBinaryMessage(chunk(2000, 2));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const emitted = onAudioData.mock.calls.map(([c]) => [
        c.serverTimeUs,
        Math.round(c.samples[0][0] * 32768),
      ]);
      expect(emitted).toEqual([
        [1000, 1],
        [2000, 2],
      ]);
    });
  });

  describe("server data limits", () => {
    afterEach(() => vi.restoreAllMocks());

    it("closes the connection on an out-of-range server value without applying the message", () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internals = core as any;
      const close = vi.spyOn(internals.transport, "close");

      internals.routeControl({
        type: "group/update",
        payload: {
          playback_state: "playing",
          group_id: "1b4e28ba-2fa1-11d2-883f-0016d3cca427",
          group_name: "Kitchen",
        },
      });

      expect(close).toHaveBeenCalledOnce();
      expect(core._stateManager.groupState).toEqual({});
    });

    it.each([
      ["closes the connection", ["playback"], ["player@v1"], 1],
      ["stays connected without 'playback'", [], ["player@v1"], 0],
      ["stays connected without the player role", ["playback"], [], 0],
    ])(
      "%s on a stream/start format the client did not offer",
      (_, activities, activeRoles, closes) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const internals = core as any;
        const close = vi.spyOn(internals.transport, "close");
        spySend(core);
        internals.routeControl({
          type: "server/activate",
          payload: { activities, active_roles: activeRoles },
        });

        internals.routeControl({
          type: "stream/start",
          payload: {
            server_transmitted: 0,
            player: { ...PCM_FORMAT, sample_rate: 96000 },
          },
        });

        expect(close).toHaveBeenCalledTimes(closes);
        expect(core.currentFormat).toBeNull();
      },
    );
  });

  describe("teardown", () => {
    it("resetPlaybackState clears playback flags without disconnecting", () => {
      core._stateManager.isPlaying = true;
      core._stateManager.currentStreamFormat = PCM_FORMAT;

      core.resetPlaybackState();

      expect(core.isPlaying).toBe(false);
      expect(core.currentFormat).toBeNull();
    });

    it("disconnect resets state but keeps volume and mute", () => {
      core._stateManager.volume = 50;
      core._stateManager.muted = true;
      core._stateManager.isPlaying = true;

      core.disconnect();

      expect(core.volume).toBe(50);
      expect(core.muted).toBe(true);
      expect(core.isPlaying).toBe(false);
      expect(core.isConnected).toBe(false);
    });

    it("a transport close reports the cached group state as cleared", () => {
      const onStateChange = vi.fn();
      const observed = new SendspinCore({
        url: "ws://127.0.0.1:9",
        onStateChange,
      });
      observed._stateManager.updateGroupState({
        playback_state: "playing",
        group_id: "g1",
        group_name: "Kitchen",
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (observed as any).onTransportClose();

      expect(observed._stateManager.groupState).toEqual({});
      expect(onStateChange.mock.lastCall?.[0].groupState).toEqual({});
    });
  });
});

describe("SendspinCore.trackProgress", () => {
  let core: SendspinCore;
  let nowMs: number;

  beforeEach(() => {
    core = new SendspinCore({ url: "ws://127.0.0.1:9" });
    nowMs = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null when metadata exists but progress is absent", () => {
    core._stateManager.updateServerState({ metadata: { timestamp: 5 } });
    expect(core.trackProgress).toBeNull();
  });

  it("interpolates position from elapsed server time at normal speed", () => {
    // No time sync -> offset 0 -> serverTimeUs == client now in us.
    // now = 2000ms -> serverTimeUs = 2_000_000us. metadata timestamp = 1_000_000us.
    // elapsed = 1_000_000us = 1000ms. speed 1000 (=1.0x).
    // expected position = track_progress(500) + 1000ms = 1500ms.
    seedMetadata(core, 1_000_000, {
      track_progress: 500,
      track_duration: 10_000,
      playback_speed: 1000,
    });
    nowMs = 2000;

    const p = core.trackProgress!;
    expect(p.positionMs).toBeCloseTo(1500, 6);
    expect(p.durationMs).toBe(10_000);
    expect(p.playbackSpeed).toBe(1.0);
  });

  it("scales the elapsed term by playback_speed/1000 (1.5x)", () => {
    // elapsed 1000ms * 1.5 = 1500ms added to track_progress 500 = 2000ms.
    seedMetadata(core, 1_000_000, {
      track_progress: 500,
      track_duration: 10_000,
      playback_speed: 1500,
    });
    nowMs = 2000;

    const p = core.trackProgress!;
    expect(p.positionMs).toBeCloseTo(2000, 6);
    expect(p.playbackSpeed).toBe(1.5);
  });

  it("clamps position to track_duration when interpolation overshoots", () => {
    seedMetadata(core, 1_000_000, {
      track_progress: 9000,
      track_duration: 10_000,
      playback_speed: 1000,
    });
    nowMs = 5000; // elapsed 4000ms -> raw 13000ms, clamp to 10000.

    expect(core.trackProgress!.positionMs).toBe(10_000);
  });

  it("clamps position to 0 when interpolation goes negative", () => {
    // Server timestamp is in the future relative to now -> negative elapsed.
    seedMetadata(core, 5_000_000, {
      track_progress: 0,
      track_duration: 10_000,
      playback_speed: 1000,
    });
    nowMs = 1000; // serverTime 1_000_000us < timestamp 5_000_000us.

    expect(core.trackProgress!.positionMs).toBe(0);
  });

  it("does NOT clamp to track_duration for live/unknown streams (track_duration === 0)", () => {
    // Spec: when track_duration == 0, position is max(calculated, 0) only,
    // never min(position, 0). A live radio stream should keep counting up.
    seedMetadata(core, 1_000_000, {
      track_progress: 30_000,
      track_duration: 0,
      playback_speed: 1000,
    });
    nowMs = 6000; // elapsed 5000ms -> expected 35000ms.

    expect(core.trackProgress!.positionMs).toBeCloseTo(35_000, 6);
  });
});

describe("SendspinCore.getCurrentServerTimeUs", () => {
  afterEach(() => vi.restoreAllMocks());

  it("floors performance.now()*1000 and applies the filter offset", () => {
    const core = new SendspinCore({ url: "ws://h" });
    // Seed a known offset on the real time filter via one measurement.
    // First measurement sets offset = measurement directly.
    core._timeFilter.update(7000, 500, 1_000_000);

    vi.spyOn(performance, "now").mockReturnValue(2000.9); // -> floor(2000900) us
    // computeServerTime = client + offset = 2_000_900 + 7000 = 2_007_900
    expect(core.getCurrentServerTimeUs()).toBe(2_007_900);
  });
});

describe("SendspinCore url option", () => {
  let captured: string[];
  let OrigWS: typeof WebSocket;

  beforeEach(() => {
    captured = [];
    OrigWS = globalThis.WebSocket;
    class FakeWS {
      static OPEN = 1;
      static CONNECTING = 0;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        captured.push(url);
        // Never fire open; connect() promise stays pending. We only need the URL.
      }
      close() {}
      send() {}
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.WebSocket = FakeWS as any;
  });

  afterEach(() => {
    globalThis.WebSocket = OrigWS;
  });

  it("connects to the url as given", () => {
    void new SendspinCore({ url: "wss://host:8927/ws/" }).connect();
    expect(captured).toEqual(["wss://host:8927/ws/"]);
  });

  it("rejects a url that does not use ws:// or wss://", async () => {
    const core = new SendspinCore({ url: "http://host:8927" });
    await expect(core.connect()).rejects.toThrow(/ws:\/\/ or wss:\/\//);
    expect(captured).toEqual([]);
  });
});

describe("SendspinCore command + state forwarding", () => {
  let core: SendspinCore;

  beforeEach(() => {
    core = new SendspinCore({ url: "ws://h" });
  });

  afterEach(() => {
    core._stateManager.clearAllIntervals();
  });

  it("forwards a controller command with command name and params merged", () => {
    const send = spySend(core);
    activateController(core);
    seedController(core, ["volume"]);
    send.mockClear();
    core.sendCommand("volume", { volume: 42 });

    expect(send).toHaveBeenCalledTimes(1);
    const msg = send.mock.calls[0][0];
    expect(msg.type).toBe("client/command");
    expect(msg.payload.controller).toEqual({ command: "volume", volume: 42 });
    core.disconnect();
  });

  it("keeps the pairing window open when connect() replaces a live socket", async () => {
    core = new SendspinCore({
      url: "ws://h",
      staticPairingCode: "12345678",
    });
    const send = spySend(core);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = core as any;
    internals.wsManager.connect = vi.fn().mockResolvedValue(undefined);
    internals.wsManager.isConnected = () => true;
    const activatePairing = () =>
      internals.routeControl({
        type: "server/activate",
        payload: {
          activities: ["pairing"],
          pairing: { method: "static_pairing_code" },
        },
      });
    core.openPairingWindow();
    activatePairing();
    expect(send.mock.lastCall?.[0].type).toBe("client/pair-init");

    await core.connect();
    send.mockClear();
    activatePairing();
    expect(send.mock.lastCall?.[0].type).toBe("client/pair-init");
    core.disconnect();
  });

  it("does not report a close when connect() replaces a live socket", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = core as any;
    internals.wsManager.connect = vi.fn().mockResolvedValue(undefined);
    internals.wsManager.isConnected = () => true;
    const onClose = vi.fn();
    core.onConnectionClose = onClose;

    await core.connect();
    expect(onClose).not.toHaveBeenCalled();
    core.disconnect();
  });

  it("keeps player state and controller commands during a pairing activation", () => {
    core = new SendspinCore({
      url: "ws://h",
      staticPairingCode: "12345678",
    });
    const send = spySend(core);
    core._timeFilter.update(0, 500, 1_000_000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (core as any).routeControl({
      type: "server/activate",
      payload: {
        activities: ["playback", "pairing"],
        active_roles: ["player@v1", "controller@v1"],
        pairing: { method: "static_pairing_code" },
      },
    });
    const state = send.mock.calls
      .map((call) => call[0])
      .find((msg) => msg.type === "client/state");
    expect(state.payload.player).toBeDefined();

    seedController(core, ["play"]);
    send.mockClear();
    core.sendCommand("play", undefined);
    expect(send.mock.calls[0][0].type).toBe("client/command");
    core.disconnect();
  });

  it("reports the same volume, mute and availability while pairing holds the output", () => {
    const order: string[] = [];
    core = new SendspinCore({
      url: "ws://h",
      onPairingCode: () => undefined,
      onOutputHold: () => order.push("app"),
    });
    core.onVolumeUpdate = () => order.push("audio");
    const send = spySend(core);
    activatePlayer(core, send);
    core.openPairingWindow();
    expect(core._stateManager.outputHeld).toBe(true);
    expect(order).toEqual(["audio", "app"]);
    expect(send).not.toHaveBeenCalled();

    core.setVolume(40);
    const { available, player } = send.mock.calls[0][0].payload;
    expect(available).toBe(true);
    expect(player).toMatchObject({ volume: 40, muted: false });
    core.cancelPairing();
    expect(core._stateManager.outputHeld).toBe(false);
  });

  it("setVolume clamps in state manager and sends a client/state update", () => {
    const send = spySend(core);
    activatePlayer(core, send);
    core.setVolume(-10);

    expect(core.volume).toBe(0); // clamped 0-100
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].type).toBe("client/state");
    expect(send.mock.calls[0][0].payload.player.volume).toBe(0);
  });

  it("setMuted updates state and sends a client/state update", () => {
    const send = spySend(core);
    activatePlayer(core, send);
    core.setMuted(true);

    expect(core.muted).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].payload.player.muted).toBe(true);
  });

  it("setVolume throws on NaN without sending state", () => {
    const send = spySend(core);
    activatePlayer(core, send);
    core.setVolume(42);
    send.mockClear();

    expect(() => core.setVolume(NaN)).toThrow(RangeError);
    expect(core.volume).toBe(42);
    expect(send).not.toHaveBeenCalled();
  });

  it("reports a hardware volume change from setVolume without echoing it to the hardware", () => {
    const onVolumeCommand = vi.fn();
    const device = { volume: 60, muted: false };
    const hardwareCore = new SendspinCore({
      url: "ws://h",
      storage: null,
      useHardwareVolume: true,
      onVolumeCommand,
      getExternalVolume: () => ({ ...device }),
    });
    const send = spySend(hardwareCore);
    activatePlayer(hardwareCore, send);

    device.volume = 25;
    device.muted = true;
    hardwareCore.setVolume(25);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].payload.player).toMatchObject({
      volume: 25,
      muted: true,
    });
    expect(onVolumeCommand).not.toHaveBeenCalled();
    hardwareCore.disconnect();
  });

  it("setVolume invokes the onVolumeUpdate callback", () => {
    const cb = vi.fn();
    core.onVolumeUpdate = cb;
    spySend(core);
    core.setVolume(30);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe("SendspinCore.setSyncDelay", () => {
  let core: SendspinCore;

  beforeEach(() => {
    core = new SendspinCore({ url: "ws://h" });
  });

  afterEach(() => {
    core._stateManager.clearAllIntervals();
  });

  it("clamps the delay, updates getSyncDelayMs, fires callback, and sends state", () => {
    const cb = vi.fn();
    core.onSyncDelayChange = cb;
    const send = spySend(core);
    activatePlayer(core, send);

    core.setSyncDelay(99999); // clamp to 5000

    expect(core.getSyncDelayMs()).toBe(5000);
    expect(cb).toHaveBeenCalledWith(5000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].payload.player.output_delay_ms).toBe(5000);
  });

  it("seeds the initial sync delay from config (clamped)", () => {
    const c2 = new SendspinCore({
      url: "ws://h",
      syncDelay: 8000,
    });
    expect(c2.getSyncDelayMs()).toBe(5000);
  });
});

describe("SendspinCore output delay persistence", () => {
  it("persists a server-commanded delay change to storage", () => {
    const storage = makeStorage();
    const core = new SendspinCore({
      url: "ws://h",
      storage,
    });

    core.handleSyncDelayChange(123);

    expect(storage.data.get(STATIC_DELAY_KEY)).toBe("123");
  });

  it("persists and reports a server set_output_delay command", () => {
    const storage = makeStorage();
    const core = new SendspinCore({ url: "ws://h", storage });
    const send = spySend(core);
    activatePlayer(core, send);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (core as any).routeControl({
      type: "server/command",
      payload: {
        player: { command: "set_output_delay", output_delay_ms: 1234 },
      },
    });

    expect(storage.data.get(STATIC_DELAY_KEY)).toBe("1234");
    expect(send.mock.calls.at(-1)![0].payload.player.output_delay_ms).toBe(
      1234,
    );
    core._stateManager.clearAllIntervals();
  });

  it("restores a persisted delay on a fresh core with the same storage", () => {
    const storage = makeStorage();
    storage.data.set(STATIC_DELAY_KEY, "321");

    const core = new SendspinCore({
      url: "ws://h",
      storage,
    });

    expect(core.getSyncDelayMs()).toBe(321);
  });

  it("ignores a delay persisted under the pre-v2 key", () => {
    const storage = makeStorage();
    storage.data.set("sendspin-static-delay-ms", "321");

    const core = new SendspinCore({
      url: "ws://h",
      storage,
    });

    expect(core.getSyncDelayMs()).toBe(0);
  });

  it("lets an explicit config.syncDelay override the persisted value", () => {
    const storage = makeStorage();
    storage.data.set(STATIC_DELAY_KEY, "321");

    const core = new SendspinCore({
      url: "ws://h",
      syncDelay: 100,
      storage,
    });

    expect(core.getSyncDelayMs()).toBe(100);
  });

  it("does not throw or persist when storage is disabled", () => {
    const core = new SendspinCore({
      url: "ws://h",
      storage: null,
    });

    expect(() => core.handleSyncDelayChange(123)).not.toThrow();
    expect(core.getSyncDelayMs()).toBe(123);
  });
});

describe("SendspinCore set_output_delay offer", () => {
  const RECORD = {
    psk: Buffer.from(new Uint8Array(32).fill(7)).toString("base64url"),
    serverId: "other-server",
  };

  const playerCommands = (send: ReturnType<typeof vi.fn>): string[] =>
    send.mock.calls.filter(([m]) => m.type === "client/state").at(-1)![0]
      .payload.player.supported_commands;

  it.each([
    { session: "unpaired", record: false, offered: true },
    { session: "unpaired", record: true, offered: false },
    { session: "paired", record: true, offered: true },
    { session: "paired", record: false, offered: true },
  ])(
    "on an $session session with record=$record, offered=$offered",
    ({ session, record, offered }) => {
      const core = new SendspinCore({
        url: "ws://h",
        longTermPsks: record ? [RECORD] : [],
      });
      if (session === "paired") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (core as any).transport.matched = { category: "long_term" };
      }
      const send = spySend(core);
      core._timeFilter.update(0, 500, 1_000_000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (core as any).routeControl({
        type: "server/activate",
        payload: { activities: ["playback"], active_roles: ["player@v1"] },
      });

      expect(playerCommands(send).includes("set_output_delay")).toBe(offered);
      core._stateManager.clearAllIntervals();
    },
  );

  it("withdraws set_output_delay from client/state when a pairing finalizes", () => {
    const core = new SendspinCore({ url: "ws://h" });
    const send = spySend(core);
    activatePlayer(core, send);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = core as any;
    internals.pskStore.addLongTerm(new Uint8Array(32).fill(9), "new-server");
    internals.pairing.deps.onEvent("finalized");

    expect(playerCommands(send)).toEqual(["volume", "mute"]);
    core._stateManager.clearAllIntervals();
  });

  it("withdraws set_output_delay after another instance on the same storage pairs", () => {
    vi.useFakeTimers();
    const storage = makeStorage();
    const core = new SendspinCore({ url: "ws://h", storage });
    const other = new SendspinCore({ url: "ws://h", storage });
    const send = spySend(core);
    activatePlayer(core, send);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (other as any).pskStore.addLongTerm(
      new Uint8Array(32).fill(9),
      "new-server",
    );
    vi.advanceTimersByTime(5000);

    expect(playerCommands(send)).toEqual(["volume", "mute"]);
    core._stateManager.clearAllIntervals();
    vi.useRealTimers();
  });
});

describe("SendspinCore volume persistence", () => {
  it("restores server-commanded volume and mute on a fresh core with the same storage", () => {
    const storage = makeStorage();
    const core = new SendspinCore({ url: "ws://h", storage });
    const send = spySend(core);
    activatePlayer(core, send);
    for (const player of [
      { command: "volume", volume: 35 },
      { command: "mute", mute: true },
    ]) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (core as any).routeControl({
        type: "server/command",
        payload: { player },
      });
    }
    core._stateManager.clearAllIntervals();

    const restored = new SendspinCore({ url: "ws://h", storage });

    expect(restored.volume).toBe(35);
    expect(restored.muted).toBe(true);
  });
});

describe("SendspinCore.disconnect ordering and idempotency", () => {
  it("resets the time filter on disconnect", () => {
    const core = new SendspinCore({ url: "ws://h" });
    core._timeFilter.update(10000, 500, 1_000_000);
    expect(core._timeFilter.is_synchronized).toBe(true);

    core.disconnect();

    expect(core._timeFilter.is_synchronized).toBe(false);
    expect(core._timeFilter.offset).toBe(0);
  });

  it("does not send goodbye when never connected", () => {
    const core = new SendspinCore({ url: "ws://h" });
    const send = spySend(core);
    core.disconnect("user_request");
    expect(send).not.toHaveBeenCalled();
  });

  it("defaults the goodbye reason to user_request, but forwards an explicit reason", () => {
    const core = new SendspinCore({ url: "ws://h" });
    const send = spySend(core);
    markTransportReady(core);

    core.disconnect();
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "client/goodbye",
        payload: { reason: "user_request" },
      }),
    );

    markTransportReady(core);
    core.disconnect("shutdown");
    expect(send).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "client/goodbye",
        payload: { reason: "shutdown" },
      }),
    );
  });

  it("fires onConnectionClose only via the close handler, not on disconnect()", () => {
    const core = new SendspinCore({ url: "ws://h" });
    const cb = vi.fn();
    core.onConnectionClose = cb;
    core.disconnect();
    expect(cb).not.toHaveBeenCalled();
  });
});

describe("SendspinCore reconnect", () => {
  let sockets: { onopen: (() => void) | null; onclose: (() => void) | null }[];
  let OrigWS: typeof WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    OrigWS = globalThis.WebSocket;
    class FakeWS {
      static OPEN = 1;
      static CONNECTING = 0;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      binaryType = "";
      onopen: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      close() {}
      send() {}
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    globalThis.WebSocket = FakeWS as any;
  });

  afterEach(() => {
    globalThis.WebSocket = OrigWS;
    vi.useRealTimers();
  });

  it("keeps the time filter after a drop and resets it when the new socket opens", () => {
    const core = new SendspinCore({ url: "ws://h" });
    void core.connect();
    sockets[0].onopen!();
    core._timeFilter.update(10000, 500, 1_000_000);

    sockets[0].onclose!();
    expect(core._timeFilter.is_synchronized).toBe(true);

    vi.runOnlyPendingTimers();
    expect(sockets).toHaveLength(2);
    sockets[1].onopen!();
    expect(core._timeFilter.is_synchronized).toBe(false);

    core.disconnect();
  });
});

describe("SendspinCore identity fallbacks", () => {
  it("derives a 43-char base64url clientId and a clientName from it", () => {
    const core = new SendspinCore({ url: "ws://h" });
    expect(core.clientId).toHaveLength(43);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cfg = (core as any).config;
    expect(cfg.clientName).toBe(
      `Sendspin JS Client (${core.clientId.slice(0, 6)})`,
    );
  });
});
