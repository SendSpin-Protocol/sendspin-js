/**
 * The required_lead_time_ms a SendspinPlayer reports while a stream plays.
 *
 * Time is fake, and the scheduler takes the latency readings on its own.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SendspinPlayer } from "../../src/index";
import type { SendspinPlayerConfig } from "../../src/types";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";

class FakeAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  baseLatency = 0;
  outputLatency: number | undefined = 0;
  destination = {};
  private elapsedMs = 0;
  private runningSinceMs = performance.now();
  get currentTime() {
    const runningMs =
      this.state === "running" ? performance.now() - this.runningSinceMs : 0;
    return (this.elapsedMs + runningMs) / 1000;
  }
  createGain() {
    return { gain: { value: 1, setTargetAtTime() {} }, connect() {} };
  }
  createMediaStreamDestination() {
    return { stream: {} };
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: () => data,
    };
  }
  createBufferSource() {
    return { playbackRate: { value: 1 }, connect() {}, start() {}, stop() {} };
  }
  suspend() {
    this.elapsedMs = this.currentTime * 1000;
    this.state = "suspended";
  }
  resume() {
    this.runningSinceMs = performance.now();
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
}

let ctx: FakeAudioContext;
let players: SendspinPlayer[];

function createPlayer(config: Partial<SendspinPlayerConfig> = {}) {
  const player = new SendspinPlayer({
    webSocket: {} as never,
    storage: null,
    requiredLeadTimeMs: 0,
    ...config,
  });
  players.push(player);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const core = (player as any).core;
  const send = vi.fn();
  core.transport.sendControl = send;
  const activate = (activities = ["playback"]) => {
    core._timeFilter.update(0, 500, 1_000_000);
    core.routeControl({
      type: "server/activate",
      payload: { activities, active_roles: ["player@v1"] },
    });
  };
  const startStream = () => {
    core.routeControl({
      type: "stream/start",
      payload: {
        server_transmitted: 0,
        player: {
          codec: "pcm",
          sample_rate: 48000,
          channels: 2,
          bit_depth: 16,
        },
      },
    });
    const startUs = (performance.now() + 3000) * 1000;
    const silence = new Float32Array(48000);
    for (let i = 0; i < 60; i++) {
      core._onAudioData({
        samples: [silence, silence],
        sampleRate: 48000,
        serverTimeUs: startUs + i * 1_000_000,
        generation: core._stateManager.streamGeneration,
      });
    }
  };
  const playerStates = () =>
    send.mock.calls
      .map(([msg]) => msg)
      .filter((msg) => msg.type === "client/state")
      .map((msg) => msg.payload.player);
  const leadTimes = (): number[] =>
    playerStates().map((state) => state.required_lead_time_ms);
  return {
    player,
    activate,
    startStream,
    playerStates,
    setVolume: (volume: number) =>
      core.routeControl({
        type: "server/command",
        payload: { player: { command: "volume", volume } },
      }),
    clear: () =>
      core.routeControl({
        type: "stream/clear",
        payload: { server_transmitted: 0 },
      }),
    leadTimes,
    leadTime: () => leadTimes().at(-1),
  };
}

// A player whose stream has played long enough for its first estimate.
async function playStream(
  latency: { base?: number; output?: number },
  config: Partial<SendspinPlayerConfig> = {},
) {
  const harness = createPlayer(config);
  await harness.player.unlock();
  ctx.baseLatency = latency.base ?? 0;
  ctx.outputLatency = latency.output;
  harness.activate();
  harness.startStream();
  await vi.advanceTimersByTimeAsync(2000);
  return harness;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.advanceTimersByTime(1000);
  players = [];
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("AudioContext", function () {
    ctx = new FakeAudioContext();
    return ctx;
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const player of players) player.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SendspinPlayer required_lead_time_ms", () => {
  const audioElement = {
    paused: true,
    play: () => Promise.resolve(),
    pause() {},
    removeAttribute() {},
    load() {},
  } as unknown as HTMLAudioElement;

  it.each([
    { mode: "direct", output: 0.024, userAgent: "", expected: 80 },
    { mode: "direct", output: undefined, userAgent: "", expected: 96 },
    {
      mode: "media-element",
      output: 0.024,
      userAgent: IPHONE_UA,
      expected: 135,
    },
  ])(
    "covers an output latency of $output s in $mode mode",
    async ({ mode, output, userAgent, expected }) => {
      vi.stubGlobal("navigator", { userAgent });
      const { leadTime } = await playStream(
        { base: 0.0053, output },
        {
          useOutputLatencyCompensation: false,
          ...(mode === "media-element" && { audioElement }),
        },
      );
      expect(leadTime()).toBe(expected);
    },
  );

  it("reports a higher app value unchanged", async () => {
    const { leadTimes } = await playStream(
      { output: 0.024 },
      { requiredLeadTimeMs: 250 },
    );
    expect(leadTimes()).toEqual([250]);
  });

  it("covers the latency iOS leaves out before an AudioContext exists", () => {
    vi.stubGlobal("navigator", { userAgent: IPHONE_UA });
    const { activate, leadTime } = createPlayer({ audioElement });
    activate();
    expect(leadTime()).toBe(105);
  });

  it("sends a rise once it has held for a second, before the periodic update", async () => {
    const { leadTimes } = await playStream({ output: 0.024 });
    const sent = leadTimes().length;

    ctx.outputLatency = 0.2;
    await vi.advanceTimersByTimeAsync(900);
    expect(leadTimes()).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(600);
    expect(leadTimes().slice(sent)).toEqual([250]);
  });

  it("does not read a stale hardware volume when the latency changes", async () => {
    let hardwareVolume = 20;
    const { playerStates, setVolume } = await playStream(
      { output: 0.024 },
      {
        useHardwareVolume: true,
        onVolumeCommand: (volume) =>
          setTimeout(() => (hardwareVolume = volume), 500),
        getExternalVolume: () => ({ volume: hardwareVolume, muted: false }),
      },
    );
    ctx.outputLatency = 0.2;
    await vi.advanceTimersByTimeAsync(900);
    setVolume(80);
    await vi.advanceTimersByTimeAsync(400);

    expect(playerStates().at(-1)).toMatchObject({
      volume: 80,
      required_lead_time_ms: 250,
    });
  });

  it("ignores a short latency spike", async () => {
    const { leadTimes } = await playStream({ output: 0.024 });
    const sent = leadTimes().length;

    ctx.outputLatency = 4.9;
    await vi.advanceTimersByTimeAsync(900);
    ctx.outputLatency = 0.024;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(leadTimes()).toHaveLength(sent);
  });

  it("sends a drop only after the older audio has played out", async () => {
    const { leadTimes } = await playStream({ output: 2 });
    await vi.advanceTimersByTimeAsync(10_000);
    const sent = leadTimes().length;

    ctx.outputLatency = 0.024;
    await vi.advanceTimersByTimeAsync(6900);
    expect(leadTimes()).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(1000);
    expect(leadTimes().slice(sent)).toEqual([74]);
  });

  it("keeps the estimate across stream/clear", async () => {
    const { player, clear, leadTime } = await playStream({ output: 0.2 });
    clear();
    player.setMinBufferMs(300);
    expect(leadTime()).toBe(250);
  });

  it("ignores the latency of a suspended AudioContext", async () => {
    const { player, leadTime } = await playStream({ output: 0.2 });
    ctx.suspend();
    ctx.outputLatency = 0;
    await vi.advanceTimersByTimeAsync(20_000);
    player.setMinBufferMs(300);
    expect(leadTime()).toBe(250);
  });

  it("does not count suspended time towards a rise", async () => {
    const { leadTimes } = await playStream({ output: 0.024 });
    const sent = leadTimes().length;

    ctx.outputLatency = 4.9;
    await vi.advanceTimersByTimeAsync(500);
    ctx.suspend();
    await vi.advanceTimersByTimeAsync(20_000);
    await ctx.resume();
    await vi.advanceTimersByTimeAsync(300);
    ctx.outputLatency = 0.024;
    await vi.advanceTimersByTimeAsync(5000);
    expect(leadTimes()).toHaveLength(sent);
  });

  it("keeps the estimate on reconnect and lowers it without a stream", async () => {
    const { player, activate, leadTime } = await playStream({ output: 0.2 });
    player.disconnect();
    ctx.outputLatency = 0.024;
    activate([]);
    expect(leadTime()).toBe(250);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(leadTime()).toBe(74);
  });

  it("forgets the estimate on destroy", async () => {
    const { player, activate, leadTime } = await playStream({ output: 0.2 });
    player.destroy();
    activate();
    expect(leadTime()).toBe(0);
  });
});
