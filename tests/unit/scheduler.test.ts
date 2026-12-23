/**
 * Unit tests for AudioScheduler clock-synced playback scheduling.
 *
 * Web Audio does not exist in node, so we install a minimal deterministic fake
 * AudioContext/AudioBuffer/source/gain. The fake's currentTime is a settable
 * number, getOutputTimestamp is omitted (so the clock stays on "estimated"),
 * and createBufferSource records start()/stop() calls. The time filter is a
 * controllable stub: computeClientTime is identity-with-offset so server
 * microseconds map predictably to client microseconds.
 *
 * Scheduling math reference (scheduler.ts computeTargetPlaybackTime):
 *   targetPlaybackTime = ctxTime + (clientTime(serverUs) - nowUs)/1e6
 *                        - outputLatencySec
 * We disable output-latency compensation in most tests to keep math clean.
 *
 * These tests assert scheduled `source.start()` times; render-offset.test.ts
 * covers the audible instant those add up to.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AudioScheduler, SYNC_ERROR_ALPHA } from "../../src/audio/scheduler";
import { StateManager } from "../../src/core/state-manager";
import { UNREPORTED_OUTPUT_LATENCY_SEC } from "../../src/audio/output-latency-tracker";
import type { DecodedAudioChunk, StreamFormat } from "../../src/types";

const SAMPLE_RATE = 48000;

// ---------------------------------------------------------------------------
// Fake Web Audio
// ---------------------------------------------------------------------------

class FakeAudioBuffer {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  private channels: Float32Array[];
  constructor(numberOfChannels: number, length: number, sampleRate: number) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = [];
    for (let c = 0; c < numberOfChannels; c++)
      this.channels.push(new Float32Array(length));
  }
  getChannelData(ch: number): Float32Array {
    return this.channels[ch];
  }
}

class FakeBufferSource {
  buffer: FakeAudioBuffer | null = null;
  playbackRate = { value: 1.0 };
  onended: (() => void) | null = null;
  started: number | null = null;
  offset = 0;
  stopped: number | null = null;
  connected = false;
  ctx: FakeAudioContext;
  constructor(ctx: FakeAudioContext) {
    this.ctx = ctx;
  }
  connect() {
    this.connected = true;
  }
  start(when: number, offset = 0) {
    this.started = when;
    this.offset = offset;
    this.ctx.startedSources.push(this);
  }
  stop(when?: number) {
    this.stopped = when ?? this.ctx.currentTime;
  }
}

class FakeGainNode {
  gain = {
    value: 1.0,
    setTargetAtTime(target: number, _startTime: number, _timeConstant: number) {
      this.value = target;
    },
  };
  connect() {}
}

class FakeAudioContext {
  currentTime = 1000; // start well past zero so playbackTime>=raw is easy
  state: "running" | "suspended" | "closed" = "running";
  sampleRate: number;
  baseLatency = 0;
  outputLatency = 0;
  destination = {};
  startedSources: FakeBufferSource[] = [];
  resumeCalls = 0;
  resumeError: Error | null = null;
  // deliberately NO getOutputTimestamp -> clock stays "estimated"
  constructor(opts?: { sampleRate?: number }) {
    this.sampleRate = opts?.sampleRate ?? 48000;
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    return new FakeAudioBuffer(channels, length, sampleRate);
  }
  createGain() {
    return new FakeGainNode();
  }
  createBufferSource() {
    return new FakeBufferSource(this);
  }
  createMediaStreamDestination() {
    return { stream: {} };
  }
  resume(): Promise<void> {
    this.resumeCalls++;
    if (this.resumeError) return Promise.reject(this.resumeError);
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
}

let lastCtx: FakeAudioContext | null = null;
let audioContextCreateCount = 0;

// ---------------------------------------------------------------------------
// Controllable time-filter stub
// ---------------------------------------------------------------------------

class FakeTimeFilter {
  synchronized = true;
  errorUs = 1000; // 1ms -> precise horizon
  driftRatio = 0;
  measurements = 5;
  // client = server + clientOffsetUs
  clientOffsetUs = 0;

  get is_synchronized() {
    return this.synchronized;
  }
  get error() {
    return this.errorUs;
  }
  get drift() {
    return this.driftRatio;
  }
  get count() {
    return this.measurements;
  }
  computeClientTime(serverUs: number): number {
    return serverUs + this.clientOffsetUs;
  }
}

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

const PCM_FORMAT: StreamFormat = {
  codec: "pcm",
  sample_rate: SAMPLE_RATE,
  channels: 2,
  bit_depth: 16,
};

function makeChunk(
  serverTimeUs: number,
  generation: number,
  frames = SAMPLE_RATE / 10, // 100ms chunk
): DecodedAudioChunk {
  return {
    samples: [new Float32Array(frames), new Float32Array(frames)],
    sampleRate: SAMPLE_RATE,
    serverTimeUs,
    generation,
  };
}

interface SchedulerHarness {
  scheduler: AudioScheduler;
  state: StateManager;
  tf: FakeTimeFilter;
}

interface Harness extends SchedulerHarness {
  ctx: FakeAudioContext;
}

function createScheduler(
  opts: Partial<ConstructorParameters<typeof AudioScheduler>[0]> = {},
): SchedulerHarness {
  const state = new StateManager();
  const tf = new FakeTimeFilter();
  const scheduler = new AudioScheduler({
    stateManager: state,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    timeFilter: tf as any,
    useOutputLatencyCompensation: false,
    syncDelayMs: 0,
    correctionMode: "sync",
    ...opts,
  });
  // currentStreamFormat drives ctx sample rate
  state.currentStreamFormat = PCM_FORMAT;
  return { scheduler, state, tf };
}

function setup(
  opts: Partial<ConstructorParameters<typeof AudioScheduler>[0]> = {},
): Harness {
  const { scheduler, state, tf } = createScheduler(opts);
  scheduler.initAudioContext();
  const ctx = lastCtx!;
  // running state so playback proceeds
  state.isPlaying = true;
  // align "now" wall clock; computeTargetPlaybackTime uses (clientTime - nowUs)
  return { scheduler, state, tf, ctx };
}

let nowMsValue = 0;

beforeEach(() => {
  nowMsValue = 5_000_000; // 5000s in ms -> matches serverTime base below
  lastCtx = null;
  audioContextCreateCount = 0;
  // global Web Audio + browser stubs
  vi.stubGlobal("AudioContext", function (opts?: { sampleRate?: number }) {
    const ctx = new FakeAudioContext(opts);
    audioContextCreateCount++;
    lastCtx = ctx;
    return ctx;
  });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("document", {
    createElement: () => ({ style: {}, play: () => Promise.resolve() }),
    body: { appendChild: () => {} },
  });
  if (typeof globalThis.performance === "undefined") {
    vi.stubGlobal("performance", { now: () => nowMsValue });
  } else {
    vi.spyOn(performance, "now").mockImplementation(() => nowMsValue);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Server time base chosen so that clientTime(serverUs) == nowUs at chunk start
// gives a target ~= ctx.currentTime + HEADROOM. nowUs = nowMsValue * 1000.
function nowUs(): number {
  return nowMsValue * 1000;
}

describe("AudioScheduler AudioContext lifecycle", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("does not resume a newly initialized context that is already running", async () => {
    const { scheduler } = createScheduler();

    expect(lastCtx).toBeNull();
    scheduler.initAudioContext();

    const ctx = lastCtx!;
    expect(audioContextCreateCount).toBe(1);
    expect(ctx.sampleRate).toBe(SAMPLE_RATE);
    expect(scheduler.getAudioContext()).toBe(ctx);

    await scheduler.resumeAudioContext();
    expect(ctx.resumeCalls).toBe(0);
  });

  it("resumes a suspended context", async () => {
    const h = setup();
    h.ctx.state = "suspended";

    await expect(h.scheduler.resumeAudioContext()).resolves.toBeUndefined();

    expect(h.ctx.resumeCalls).toBe(1);
    expect(h.ctx.state).toBe("running");
  });

  it("leaves an already-running context untouched", async () => {
    const h = setup();

    await expect(h.scheduler.resumeAudioContext()).resolves.toBeUndefined();

    expect(h.ctx.resumeCalls).toBe(0);
    expect(h.ctx.state).toBe("running");
  });

  it("keeps repeated initialization and resume calls idempotent", async () => {
    const { scheduler } = createScheduler();
    scheduler.initAudioContext();
    const ctx = lastCtx!;
    ctx.state = "suspended";

    scheduler.initAudioContext();
    await scheduler.resumeAudioContext();
    await scheduler.resumeAudioContext();

    expect(audioContextCreateCount).toBe(1);
    expect(ctx.resumeCalls).toBe(1);
    expect(ctx.state).toBe("running");
  });

  it("creates a new context after close", () => {
    const { scheduler } = createScheduler();
    scheduler.initAudioContext();
    const firstCtx = lastCtx;

    scheduler.close();
    scheduler.initAudioContext();

    expect(audioContextCreateCount).toBe(2);
    expect(lastCtx).not.toBe(firstCtx);
  });

  it("propagates resume failures and allows retrying", async () => {
    const h = setup();
    const resumeError = new Error("resume blocked");
    h.ctx.state = "suspended";
    h.ctx.resumeError = resumeError;

    await expect(h.scheduler.resumeAudioContext()).rejects.toBe(resumeError);
    expect(h.ctx.resumeCalls).toBe(1);
    expect(h.ctx.state).toBe("suspended");

    h.ctx.resumeError = null;
    await expect(h.scheduler.resumeAudioContext()).resolves.toBeUndefined();
    expect(h.ctx.resumeCalls).toBe(2);
    expect(h.ctx.state).toBe("running");
  });
});

describe("AudioScheduler scheduling math", () => {
  it("first chunk schedules at ctxTime when chunk client time == now", () => {
    const { scheduler, ctx, tf } = setup();
    // serverTime maps to clientTime == nowUs -> delta 0
    const serverTime = nowUs();
    tf.clientOffsetUs = 0;
    scheduler.handleDecodedChunk(makeChunk(serverTime, 0));
    scheduler.processAudioQueue();

    expect(ctx.startedSources.length).toBe(1);
    const src = ctx.startedSources[0];
    // The target is the mapped client instant itself.
    expect(src.started!).toBeCloseTo(ctx.currentTime, 6);
    expect(src.playbackRate.value).toBe(1.0);
  });

  it("subtracts syncDelayMs from the schedule time of the first chunk", () => {
    const syncDelayMs = 50;
    const { scheduler, ctx } = setup({ syncDelayMs });
    // 1s of lead so the earlier start is not clamped up to "now"
    scheduler.handleDecodedChunk(makeChunk(nowUs() + 1_000_000, 0));
    scheduler.processAudioQueue();

    const src = ctx.startedSources[0];
    // playbackTime = ctxTime + 1 ; scheduleTime = playbackTime - 0.05
    expect(src.started!).toBeCloseTo(
      ctx.currentTime + 1 - syncDelayMs / 1000,
      6,
    );
  });

  it("compensates iOS WebKit without changing the user sync delay", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
    });
    const { scheduler, ctx } = setup({
      useOutputLatencyCompensation: true,
    });
    scheduler.handleDecodedChunk(makeChunk(nowUs() + 1_000_000, 0));
    scheduler.processAudioQueue();

    expect(scheduler.getSyncDelayMs()).toBe(0);
    expect(scheduler.syncInfo.outputLatencyMs).toBe(55);
    expect(ctx.startedSources[0].started!).toBeCloseTo(
      ctx.currentTime + 0.945,
      6,
    );
  });

  it("ignores an implausibly large reported outputLatency", () => {
    const { scheduler, ctx } = setup({ useOutputLatencyCompensation: true });
    ctx.outputLatency = 55.392;
    scheduler.handleDecodedChunk(makeChunk(nowUs() + 1_000_000, 0));
    scheduler.processAudioQueue();

    expect(ctx.startedSources[0].started!).toBeCloseTo(
      ctx.currentTime + 1 - UNREPORTED_OUTPUT_LATENCY_SEC,
      6,
    );
  });

  it("does not apply the WebKit correction when latency compensation is disabled", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
    });
    const { scheduler, ctx } = setup({
      useOutputLatencyCompensation: false,
    });
    scheduler.handleDecodedChunk(makeChunk(nowUs() + 1_000_000, 0));
    scheduler.processAudioQueue();

    expect(ctx.startedSources[0].started!).toBeCloseTo(ctx.currentTime + 1, 6);
  });

  it("future-timestamped chunk schedules later by the client-time delta", () => {
    const { scheduler, ctx } = setup();
    // 2 seconds in the future (server clock)
    const serverTime = nowUs() + 2_000_000;
    scheduler.handleDecodedChunk(makeChunk(serverTime, 0));
    scheduler.processAudioQueue();

    const src = ctx.startedSources[0];
    expect(src.started!).toBeCloseTo(ctx.currentTime + 2, 6);
  });
});

describe("AudioScheduler late-chunk dropping", () => {
  it("drops a chunk whose playback time is in the past (spec: drop late chunks)", () => {
    const { scheduler, ctx } = setup();
    // playbackTime ~ ctxTime + headroom + delta. Make delta hugely negative.
    const serverTime = nowUs() - 10_000_000; // 10s in the past
    scheduler.handleDecodedChunk(makeChunk(serverTime, 0));
    scheduler.processAudioQueue();

    // scheduleTime < raw ctx time => skipped, no source started
    expect(ctx.startedSources.length).toBe(0);
  });

  it("drops a chunk whose start is past once the output delay is subtracted", () => {
    const { scheduler, ctx } = setup({ syncDelayMs: 200 });
    const base = nowUs() + 100_000;
    scheduler.handleDecodedChunk(makeChunk(base, 0));
    scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));
    scheduler.processAudioQueue();

    // The second chunk is due in 200ms, so it starts now.
    expect(ctx.startedSources.length).toBe(1);
    expect(ctx.startedSources[0].started!).toBeCloseTo(ctx.currentTime, 6);
  });
});

describe("AudioScheduler canStillPlay", () => {
  it("accepts a late chunk only while buffered audio is playing", () => {
    const { scheduler, ctx } = setup();
    const now = nowUs();
    expect(scheduler.canStillPlay(now - 1_000, now)).toBe(false);
    expect(scheduler.canStillPlay(now, now)).toBe(true);

    scheduler.handleDecodedChunk(makeChunk(now + 500_000, 0));
    scheduler.processAudioQueue();
    expect(ctx.startedSources).toHaveLength(1);
    expect(scheduler.canStillPlay(now - 1_000, now)).toBe(true);

    ctx.currentTime += 60;
    expect(scheduler.canStillPlay(now - 1_000, now)).toBe(false);
  });

  it("counts the output delay when nothing is playing", () => {
    const { scheduler } = setup();
    scheduler.setSyncDelay(2000);
    const now = nowUs();
    expect(scheduler.canStillPlay(now + 1_999_000, now)).toBe(false);
    expect(scheduler.canStillPlay(now + 2_000_000, now)).toBe(true);
  });
});

describe("AudioScheduler clock-not-synced gating", () => {
  it("reports each scheduled chunk that finishes playing", () => {
    const { scheduler, ctx } = setup();
    const onSourceEnded = vi.fn();
    scheduler.onSourceEnded = onSourceEnded;
    scheduler.handleDecodedChunk(makeChunk(nowUs(), 0));
    scheduler.processAudioQueue();

    ctx.startedSources[0].onended!();

    expect(onSourceEnded).toHaveBeenCalledOnce();
  });

  it("schedules once the filter becomes synchronized", () => {
    const { scheduler, ctx, tf } = setup();
    tf.synchronized = false;
    scheduler.handleDecodedChunk(makeChunk(nowUs(), 0));
    scheduler.processAudioQueue();
    expect(ctx.startedSources.length).toBe(0);

    tf.synchronized = true;
    scheduler.processAudioQueue();
    expect(ctx.startedSources.length).toBe(1);
  });

  it("keeps scheduled audio playing while the filter is unsynchronized", () => {
    const { scheduler, ctx, tf } = setup();
    for (let i = 0; i < 20; i++) {
      scheduler.handleDecodedChunk(makeChunk(nowUs() + i * 100_000, 0));
    }
    scheduler.processAudioQueue();
    expect(ctx.startedSources.length).toBeGreaterThan(0);

    // A reset filter maps server time far from the scheduled audio.
    tf.synchronized = false;
    tf.clientOffsetUs = 60_000_000;
    for (let i = 0; i < 8; i++) {
      nowMsValue += 250;
      ctx.currentTime += 0.25;
      (scheduler as any).checkRecorrection();
    }

    expect(ctx.startedSources.every((src) => src.stopped === null)).toBe(true);
  });
});

describe("AudioScheduler generation / seek handling", () => {
  it("drops decoded chunks from a stale generation", () => {
    const { scheduler, state, ctx } = setup();
    const stale = state.streamGeneration; // 0
    state.resetStreamAnchors(); // generation -> 1
    scheduler.handleDecodedChunk(makeChunk(nowUs(), stale));
    scheduler.processAudioQueue();
    expect(ctx.startedSources.length).toBe(0);
  });

  it("processAudioQueue filters out queued chunks from a previous generation", () => {
    const { scheduler, state, ctx } = setup();
    // enqueue current-gen chunk, then bump generation before processing
    scheduler.handleDecodedChunk(makeChunk(nowUs(), state.streamGeneration));
    state.resetStreamAnchors();
    scheduler.processAudioQueue();
    expect(ctx.startedSources.length).toBe(0);
  });

  it("clearBuffers stops scheduled sources and empties the queue", () => {
    const { scheduler, ctx } = setup();
    scheduler.handleDecodedChunk(makeChunk(nowUs(), 0));
    scheduler.processAudioQueue();
    const src = ctx.startedSources[0];
    expect(src.stopped).toBeNull();
    scheduler.clearBuffers();
    expect(src.stopped).not.toBeNull();
    expect(scheduler.measureBufferedPlaybackRunwaySec()).toBe(0);
  });
});

describe("AudioScheduler clear from a timestamp", () => {
  const CHUNK_US = 100_000;

  it("drops audio at or after from_timestamp and continues the replacement after the kept audio", () => {
    const h = setup();
    const base = nowUs() + 500_000;
    for (let i = 0; i < 3; i++) {
      h.scheduler.handleDecodedChunk(
        makeChunk(base + i * CHUNK_US, h.state.streamGeneration),
      );
    }
    h.scheduler.processAudioQueue();
    const [a, b, c] = h.ctx.startedSources;

    h.state.clearStreamFrom(base + CHUNK_US);
    h.scheduler.clearBuffersFrom(base + CHUNK_US);
    expect(a.stopped).toBeNull();
    expect(b.stopped).not.toBeNull();
    expect(c.stopped).not.toBeNull();

    // A resync would place the replacement 3 ms later than the kept audio's end.
    h.tf.clientOffsetUs = 3_000;
    h.scheduler.handleDecodedChunk(
      makeChunk(base + CHUNK_US, h.state.streamGeneration),
    );
    h.scheduler.processAudioQueue();
    const replacement = h.ctx.startedSources[3];
    expect(replacement.started!).toBeCloseTo(
      a.started! + a.buffer!.duration,
      6,
    );
  });
});

describe("AudioScheduler consecutive-chunk continuity", () => {
  it("schedules consecutive in-sync chunks back-to-back (no gap)", () => {
    const { scheduler, ctx } = setup();
    const chunkUs = 100_000; // 100ms
    const base = nowUs();
    scheduler.handleDecodedChunk(makeChunk(base, 0));
    scheduler.handleDecodedChunk(makeChunk(base + chunkUs, 0));
    scheduler.processAudioQueue();

    expect(ctx.startedSources.length).toBe(2);
    const [a, b] = ctx.startedSources;
    // Second chunk starts exactly when the first ends (rate 1.0).
    expect(b.started!).toBeCloseTo(a.started! + a.buffer!.duration, 6);
    // Both at nominal rate when perfectly in sync.
    expect(a.playbackRate.value).toBe(1.0);
    expect(b.playbackRate.value).toBe(1.0);
  });
});

describe("AudioScheduler drift correction (sync mode)", () => {
  // The correction branch keys off the EMA-smoothed error, seeded from 0 after
  // the first chunk. So a single correction chunk with raw error R produces
  // smoothedError = SYNC_ERROR_ALPHA * R. offsetForSmoothedMs sizes the raw
  // offset to land a target smoothed error in the desired band, independent of
  // the alpha value. The first chunk establishes nextPlaybackTime at offset 0.
  // The offset is then applied for one contiguous second chunk (no gap, so the
  // in-sync correction branch runs, not the gap branch).

  // Raw clientOffset (µs) that yields the given smoothed error (ms) after one chunk.
  function offsetForSmoothedMs(ms: number): number {
    return Math.round((ms / SYNC_ERROR_ALPHA) * 1000);
  }

  function primeFirstChunk(h: Harness, base: number) {
    h.scheduler.handleDecodedChunk(makeChunk(base, 0));
    h.scheduler.processAudioQueue();
  }

  function correctOnce(h: Harness, base: number, offsetUs: number) {
    h.tf.clientOffsetUs = offsetUs;
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));
    h.scheduler.processAudioQueue();
  }

  it("applies no correction (rate 1.0) when smoothed error is below the deadband", () => {
    const h = setup();
    const base = nowUs();
    primeFirstChunk(h, base);
    correctOnce(h, base, 0); // raw 0 -> smoothed 0 -> deadband
    const last = h.ctx.startedSources.at(-1)!;
    expect(last.playbackRate.value).toBe(1.0);
    expect(h.scheduler.syncInfo.correctionMethod).toBe("none");
  });

  it("uses sample insertion/deletion for small smoothed errors (samples band)", () => {
    const h = setup();
    const base = nowUs();
    primeFirstChunk(h, base);
    // smoothed 2ms, in (deadband 1, samplesBelow 8).
    correctOnce(h, base, offsetForSmoothedMs(2));
    expect(h.scheduler.syncInfo.correctionMethod).toBe("samples");
    expect([1, -1]).toContain(h.scheduler.syncInfo.samplesAdjusted);
  });

  it("keeps the following chunk contiguous after a sample deletion", () => {
    const h = setup();
    const base = nowUs();
    primeFirstChunk(h, base);
    correctOnce(h, base, -offsetForSmoothedMs(2));
    expect(h.scheduler.syncInfo.samplesAdjusted).toBe(-1);

    h.scheduler.handleDecodedChunk(makeChunk(base + 200_000, 0));
    h.scheduler.processAudioQueue();
    const [, b, c] = h.ctx.startedSources;
    expect(c.started!).toBeCloseTo(b.started! + b.buffer!.duration, 9);

    // Also when the following chunk replaces cleared audio.
    h.state.clearStreamFrom(base + 200_000);
    h.scheduler.clearBuffersFrom(base + 200_000);
    h.scheduler.handleDecodedChunk(
      makeChunk(base + 200_000, h.state.streamGeneration),
    );
    h.scheduler.processAudioQueue();
    const replacement = h.ctx.startedSources[3];
    expect(replacement.started!).toBeCloseTo(
      b.started! + b.buffer!.duration,
      9,
    );
  });

  it("uses playback-rate adjustment for medium smoothed errors in sync mode", () => {
    const h = setup();
    const base = nowUs();
    primeFirstChunk(h, base);
    // smoothed 30ms, in (samplesBelow 8, resyncAbove 200).
    correctOnce(h, base, offsetForSmoothedMs(30));
    expect(h.scheduler.syncInfo.correctionMethod).toBe("rate");
    expect([0.995, 0.997, 1.003, 1.005]).toContain(
      h.scheduler.syncInfo.playbackRate,
    );
  });

  it("keeps the firm rate tier within the ±0.5% spec cap for large sub-resync errors", () => {
    const h = setup();
    const base = nowUs();
    primeFirstChunk(h, base);
    // smoothed 50ms, above rate2AboveMs (35) and below resync (200).
    correctOnce(h, base, offsetForSmoothedMs(50));
    expect(h.scheduler.syncInfo.correctionMethod).toBe("rate");
    expect(Math.abs(h.scheduler.syncInfo.playbackRate - 1)).toBeLessThanOrEqual(
      0.005 + 1e-9,
    );
  });

  it("hard-resyncs when smoothed error exceeds resyncAboveMs (after startup grace)", () => {
    const h = setup();
    const base = nowUs();
    primeFirstChunk(h, base);
    const resyncsBefore = h.scheduler.syncInfo.resyncCount;
    // Hard resync is suppressed during the ~1s startup grace on the estimated
    // clock, so advance the wall clock past it before driving the error. Keep
    // server timestamps contiguous (no gap) so the in-sync resync branch
    // runs, not the gap branch.
    nowMsValue += 2000;
    // Drive smoothed error to 250ms (> resyncAbove 200). nowUs advanced 2s, so
    // add 2s to the offset to keep the raw error at the intended magnitude.
    h.tf.clientOffsetUs = 2_000_000 + offsetForSmoothedMs(250);
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));
    h.scheduler.processAudioQueue();
    expect(h.scheduler.syncInfo.correctionMethod).toBe("resync");
    expect(h.scheduler.syncInfo.resyncCount).toBeGreaterThan(resyncsBefore);
  });
});

describe("AudioScheduler server-timestamp gap handling", () => {
  it("hard-resyncs on a large gap between consecutive server timestamps", () => {
    const h = setup();
    const base = nowUs();
    h.scheduler.handleDecodedChunk(makeChunk(base, 0));
    h.scheduler.processAudioQueue();
    // Next chunk's server time jumps far beyond the previous chunk end
    // (>0.1s gap from lastScheduledServerTime) -> gap branch resync.
    h.scheduler.handleDecodedChunk(makeChunk(base + 5_000_000, 0));
    h.scheduler.processAudioQueue();
    expect(h.scheduler.syncInfo.correctionMethod).toBe("resync");
  });

  it.each([20, 99])(
    "starts a chunk at its own timestamp after a %i ms gap",
    (gapMs) => {
      const { scheduler, ctx } = setup();
      const base = nowUs();
      scheduler.handleDecodedChunk(makeChunk(base, 0));
      scheduler.handleDecodedChunk(makeChunk(base + 100_000 + gapMs * 1000, 0));
      scheduler.processAudioQueue();

      const [a, b] = ctx.startedSources;
      expect(b.started!).toBeCloseTo(a.started! + 0.1 + gapMs / 1000, 6);
    },
  );
});

describe("AudioScheduler cutover backlog handling", () => {
  it("drops late backlog on a cutover instead of clamping it forward", () => {
    const h = setup();
    const base = nowUs();
    // Schedule 5 contiguous 100ms chunks so several sources are pending.
    for (let i = 0; i < 5; i++) {
      h.scheduler.handleDecodedChunk(makeChunk(base + i * 100_000, 0));
    }
    h.scheduler.processAudioQueue();
    expect(h.ctx.startedSources.length).toBeGreaterThanOrEqual(2);

    // A filter correction shifts the mapping so all buffered audio is now ~2s late.
    h.tf.clientOffsetUs = -2_000_000;
    const startedBeforeCutover = h.ctx.startedSources.length;

    // A runtime sync-delay change triggers a guarded cutover (sync mode).
    h.scheduler.setSyncDelay(10);

    // The late backlog is dropped, not re-scheduled at clamped-forward times.
    expect(h.ctx.startedSources.length - startedBeforeCutover).toBe(0);
  });
});

describe("AudioScheduler replacing audio without losing any", () => {
  // When each source that was not cut plays.
  function played(h: Harness) {
    return h.ctx.startedSources
      .filter((s) => s.stopped === null)
      .map((s) => ({
        start: s.started!,
        end:
          s.started! + (s.buffer!.duration - s.offset) / s.playbackRate.value,
      }))
      .sort((a, b) => a.start - b.start);
  }

  it("continues right after the placed audio when less than the guard is placed", () => {
    const h = setup();
    const base = nowUs();
    for (const ms of [50, 150]) {
      h.scheduler.handleDecodedChunk(makeChunk(base + ms * 1000, 0));
    }
    h.scheduler.processAudioQueue();

    h.scheduler.setSyncDelay(1);
    h.scheduler.handleDecodedChunk(makeChunk(base + 250_000, 0));
    h.scheduler.processAudioQueue();

    const [, second, third] = h.ctx.startedSources;
    expect(third.started!).toBeCloseTo(second.started! + 0.1, 6);
    expect(third.offset).toBeCloseTo(0.001, 6);
  });

  it("starts right away when a cutover keeps no audio", () => {
    const h = setup();
    const base = nowUs();
    h.scheduler.handleDecodedChunk(makeChunk(base + 400_000, 0));
    h.scheduler.processAudioQueue();

    h.tf.clientOffsetUs = -350_000;
    h.scheduler.setSyncDelay(10);

    const replacement = h.ctx.startedSources.at(-1)!;
    expect(replacement.started!).toBeCloseTo(h.ctx.currentTime + 0.04, 6);
    expect(replacement.offset).toBe(0);
  });

  it("stays in sync after one resync when playback is late in quality mode", () => {
    const h = setup({ correctionMode: "quality" });
    const chunkUs = 20_000;
    const frames = SAMPLE_RATE / 50;
    const base = nowUs();
    const step = (i: number) => {
      h.scheduler.handleDecodedChunk(
        makeChunk(base + 1_000_000 + i * chunkUs, 0, frames),
      );
      h.scheduler.processAudioQueue();
      nowMsValue += 20;
      h.ctx.currentTime += 0.02;
    };
    // Past the startup grace, then the clocks move and playback is 60 ms late.
    for (let i = 0; i < 100; i++) step(i);
    h.tf.clientOffsetUs = -60_000;
    for (let i = 100; i < 500; i++) step(i);

    expect(h.scheduler.syncInfo.resyncCount).toBe(1);
    expect(h.scheduler.syncInfo.syncErrorMs).toBeCloseTo(0, 6);
    const sources = played(h);
    for (let i = 1; i < sources.length; i++) {
      expect(sources[i].start).toBeCloseTo(sources[i - 1].end, 6);
    }
  });

  it("continues after the audio a clear kept right after a cutover", () => {
    const h = setup();
    const base = nowUs();
    for (const ms of [50, 150]) {
      h.scheduler.handleDecodedChunk(makeChunk(base + ms * 1000, 0));
    }
    h.scheduler.processAudioQueue();
    const [kept] = h.ctx.startedSources;

    h.scheduler.setSyncDelay(1);
    h.state.clearStreamFrom(base + 150_000);
    h.scheduler.clearBuffersFrom(base + 150_000);
    h.scheduler.handleDecodedChunk(
      makeChunk(base + 150_000, h.state.streamGeneration),
    );
    h.scheduler.processAudioQueue();

    const replacement = h.ctx.startedSources.at(-1)!;
    expect(replacement.started!).toBeCloseTo(kept.started! + 0.1, 6);
    expect(replacement.offset).toBeCloseTo(0.001, 6);
  });

  it("plays a resent chunk once", () => {
    const h = setup();
    const base = nowUs() + 1_000_000;
    const send = (i: number) =>
      h.scheduler.handleDecodedChunk(
        makeChunk(base + i * 50_000, 0, SAMPLE_RATE / 20),
      );
    for (let i = 0; i < 10; i++) send(i);
    h.scheduler.processAudioQueue();
    // Past the startup grace, so the resend may replace placed audio.
    nowMsValue += 1_100;
    h.ctx.currentTime += 1.1;
    // 1 ms late, so the placed copy starts after the resent one should.
    h.tf.clientOffsetUs = -1_000;
    send(4);
    h.scheduler.processAudioQueue();

    const sources = played(h);
    expect(sources).toHaveLength(10);
    for (let i = 1; i < sources.length; i++) {
      expect(sources[i].start).toBeCloseTo(sources[i - 1].end, 6);
    }
  });

  it("never plays a chunk after a server gap over audio that is still playing", () => {
    const h = setup();
    const base = nowUs();
    for (let i = 0; i < 3; i++) {
      h.scheduler.handleDecodedChunk(makeChunk(base + i * 100_000, 0));
    }
    h.scheduler.processAudioQueue();

    // Playback is 170 ms late and the startup grace blocks another resync.
    h.tf.clientOffsetUs = -170_000;
    h.scheduler.handleDecodedChunk(makeChunk(base + 420_000, 0));
    h.scheduler.processAudioQueue();

    const [, , third, afterGap] = h.ctx.startedSources;
    expect(third.stopped).toBeNull();
    expect(afterGap.started!).toBeCloseTo(third.started! + 0.1, 6);
    expect(afterGap.offset).toBeCloseTo(0.05, 6);
  });

  it("continues after the placed audio when a resync drops the resent chunk", () => {
    const h = setup();
    const base = nowUs() + 1_000_000;
    const half = SAMPLE_RATE / 20;
    h.scheduler.handleDecodedChunk(makeChunk(base, 0));
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0, half));
    h.scheduler.processAudioQueue();
    // Past the startup grace, so the resend may replace placed audio.
    nowMsValue += 1_010;
    h.ctx.currentTime += 1.01;
    // Playback is 10 ms late, so the first chunk outlasts its resent half.
    h.tf.clientOffsetUs = -10_000;
    h.scheduler.handleDecodedChunk(makeChunk(base + 50_000, 0, half));
    h.scheduler.processAudioQueue();

    const sources = played(h);
    expect(sources).toHaveLength(2);
    expect(sources[1].start).toBeCloseTo(sources[0].end, 6);
  });

  it("does not repeat kept audio when a resent chunk waits during a cutover", () => {
    const h = setup({ syncDelayMs: 140 });
    const base = nowUs();
    for (const ms of [190, 290]) {
      h.scheduler.handleDecodedChunk(makeChunk(base + ms * 1000, 0));
    }
    h.scheduler.processAudioQueue();
    h.scheduler.handleDecodedChunk(makeChunk(base + 190_000, 0));

    h.scheduler.setSyncDelay(1);

    const sources = played(h);
    expect(sources).toHaveLength(2);
  });

  it("plays an earlier chunk that arrives after later audio was placed", () => {
    const h = setup();
    const base = nowUs();
    h.scheduler.handleDecodedChunk(makeChunk(base + 500_000, 0));
    h.scheduler.processAudioQueue();
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));
    h.scheduler.processAudioQueue();

    expect(h.ctx.startedSources).toHaveLength(2);
    const [later, earlier] = h.ctx.startedSources;
    expect(later.stopped).toBeNull();
    expect(earlier.started!).toBeCloseTo(later.started! - 0.4, 6);
    expect(earlier.offset).toBe(0);
  });

  it("plays an earlier chunk that waits during a cutover", () => {
    const h = setup();
    const base = nowUs();
    h.scheduler.handleDecodedChunk(makeChunk(base + 250_000, 0));
    h.scheduler.processAudioQueue();
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));

    h.scheduler.setSyncDelay(1);

    expect(h.ctx.startedSources).toHaveLength(2);
    const [kept, earlier] = h.ctx.startedSources;
    expect(kept.stopped).toBeNull();
    expect(earlier.started!).toBeCloseTo(kept.started! - 0.151, 6);
    expect(earlier.offset).toBe(0);
  });

  it("continues after the kept audio once an earlier chunk filled the time before it", () => {
    const h = setup();
    const base = nowUs();
    const send = (ms: number) =>
      h.scheduler.handleDecodedChunk(
        makeChunk(base + ms * 1000, 0, SAMPLE_RATE / 50),
      );
    send(250);
    h.scheduler.processAudioQueue();
    send(230);
    send(270);

    h.scheduler.setSyncDelay(10);

    const sources = played(h);
    expect(sources).toHaveLength(3);
    expect(sources[1].start).toBeGreaterThanOrEqual(sources[0].end);
    expect(sources[2].start).toBeCloseTo(sources[1].end, 6);
  });

  it("adds no silence after a chunk that is over before the kept audio ends", () => {
    const h = setup();
    const base = nowUs();
    const send = (ms: number) =>
      h.scheduler.handleDecodedChunk(
        makeChunk(base + ms * 1000, 0, SAMPLE_RATE / 50),
      );
    send(250);
    h.scheduler.processAudioQueue();
    for (const ms of [230, 270, 290]) send(ms);

    h.scheduler.setSyncDelay(25);

    const sources = played(h);
    expect(sources).toHaveLength(3);
    expect(sources[2].start).toBeCloseTo(sources[1].end, 6);
  });
});

describe("AudioScheduler cut requeue ordering", () => {
  it("restores serverTime order when a cut requeues behind a queued chunk", () => {
    const h = setup();
    const base = nowUs();
    // Two chunks scheduled, then a later one left queued.
    h.scheduler.handleDecodedChunk(makeChunk(base, 0));
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));
    h.scheduler.processAudioQueue();
    expect(h.ctx.startedSources.length).toBe(2);
    h.tf.synchronized = false;
    h.scheduler.handleDecodedChunk(makeChunk(base + 200_000, 0));

    // A cut mirrors the one processAudioQueue makes mid-drain, after its sort.
    (h.scheduler as any).cutScheduledSources(h.ctx.currentTime);

    const queued = (h.scheduler as any).audioBufferQueue as Array<{
      serverTime: number;
    }>;
    expect(queued.map((c) => c.serverTime)).toEqual([
      base,
      base + 100_000,
      base + 200_000,
    ]);
  });
});

describe("AudioScheduler quality mode thresholds", () => {
  it("never uses playback-rate changes in quality mode", () => {
    const h = setup({ correctionMode: "quality" });
    const base = nowUs();
    h.scheduler.handleDecodedChunk(makeChunk(base, 0));
    h.scheduler.processAudioQueue();
    // 20ms error: in sync mode this is a rate change; in quality, rate2/rate1
    // are Infinity and samplesBelowMs is 35 -> should be samples, not rate.
    h.tf.clientOffsetUs = 20_000;
    h.scheduler.handleDecodedChunk(makeChunk(base + 100_000, 0));
    h.scheduler.processAudioQueue();
    expect(h.scheduler.syncInfo.playbackRate).toBe(1.0);
    expect(h.scheduler.syncInfo.correctionMethod).not.toBe("rate");
  });

  it("reschedules buffered audio at a changed output delay in quality mode", () => {
    const h = setup({ correctionMode: "quality" });
    h.scheduler.handleDecodedChunk(makeChunk(nowUs() + 1_000_000, 0));
    h.scheduler.processAudioQueue();
    const first = h.ctx.startedSources[0];

    h.scheduler.setSyncDelay(100);

    expect(first.stopped).not.toBeNull();
    expect(h.ctx.startedSources.at(-1)!.started!).toBeCloseTo(
      first.started! - 0.1,
      6,
    );
  });

  it("trims the chunk that overlaps the kept tail after a delay increase", () => {
    const h = setup({ correctionMode: "quality-local" });
    const base = nowUs();
    for (let i = 0; i < 3; i++) {
      h.scheduler.handleDecodedChunk(
        makeChunk(base + 250_000 + i * 100_000, 0),
      );
    }
    h.scheduler.processAudioQueue();
    const [, second, third] = h.ctx.startedSources;

    h.scheduler.setSyncDelay(10);

    const restarted = h.ctx.startedSources.slice(3);
    expect(restarted[0].started!).toBeCloseTo(second.started!, 6);
    expect(restarted[0].offset).toBeCloseTo(0.01, 6);
    expect(restarted[1].started!).toBeCloseTo(third.started! - 0.01, 6);
  });
});

describe("AudioScheduler horizon / buffering", () => {
  it("stops scheduling once the target horizon is filled", () => {
    const h = setup();
    // precise clock -> 20s horizon. Enqueue 250 x 100ms = 25s of audio.
    const base = nowUs();
    for (let i = 0; i < 250; i++) {
      h.scheduler.handleDecodedChunk(makeChunk(base + i * 100_000, 0));
    }
    h.scheduler.processAudioQueue();
    const scheduledDurationSec = h.ctx.startedSources.reduce(
      (s, src) => s + src.buffer!.duration,
      0,
    );
    // Should not have scheduled the full 25s; capped near the 20s horizon.
    // The loop breaks before adding the chunk that crosses the horizon, so the
    // scheduled total lands just under 20s (one 100ms chunk short).
    expect(scheduledDurationSec).toBeLessThan(25);
    expect(scheduledDurationSec).toBeGreaterThanOrEqual(19.5);
  });

  it("measureBufferedPlaybackRunwaySec counts queued (unscheduled) audio", () => {
    const h = setup();
    h.tf.synchronized = false; // keep everything queued, nothing scheduled
    const base = nowUs();
    for (let i = 0; i < 5; i++)
      h.scheduler.handleDecodedChunk(makeChunk(base + i * 100_000, 0));
    h.scheduler.processAudioQueue();
    // 5 x 100ms = 0.5s queued
    expect(h.scheduler.measureBufferedPlaybackRunwaySec()).toBeCloseTo(0.5, 6);
  });
});

describe("AudioScheduler empty / no-context edge cases", () => {
  it("processAudioQueue is a no-op with an empty queue", () => {
    const h = setup();
    expect(() => h.scheduler.processAudioQueue()).not.toThrow();
    expect(h.ctx.startedSources.length).toBe(0);
  });

  it("handleDecodedChunk before initAudioContext does not throw and drops the chunk", () => {
    const state = new StateManager();
    const tf = new FakeTimeFilter();
    const scheduler = new AudioScheduler({
      stateManager: state,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      timeFilter: tf as any,
      useOutputLatencyCompensation: false,
    });
    state.isPlaying = true;
    expect(() =>
      scheduler.handleDecodedChunk(makeChunk(nowUs(), 0)),
    ).not.toThrow();
    expect(scheduler.measureBufferedPlaybackRunwaySec()).toBe(0);
  });

  it("does not schedule while the AudioContext is suspended", () => {
    const h = setup();
    h.ctx.state = "suspended";
    h.scheduler.handleDecodedChunk(makeChunk(nowUs(), 0));
    h.scheduler.processAudioQueue();
    expect(h.ctx.startedSources.length).toBe(0);
  });
});

describe("AudioScheduler volume", () => {
  it("applies the perceptual (volume/100)^1.5 curve to gain", () => {
    const h = setup();
    const gain = (h.scheduler as any).gainNode;

    h.state.volume = 50;
    h.scheduler.updateVolume();
    expect(gain.gain.value).toBeCloseTo(Math.pow(0.5, 1.5), 6);

    h.state.volume = 100;
    h.scheduler.updateVolume();
    expect(gain.gain.value).toBeCloseTo(1.0, 6);

    h.state.volume = 0;
    h.scheduler.updateVolume();
    expect(gain.gain.value).toBeCloseTo(0, 6);
  });

  it("maps muted to gain 0 regardless of volume", () => {
    const h = setup();
    h.state.volume = 80;
    h.state.muted = true;
    h.scheduler.updateVolume();
    const gain = (h.scheduler as any).gainNode;
    expect(gain.gain.value).toBe(0);
  });

  it("keeps gain at 1.0 when hardware volume is used", () => {
    const h = setup({ useHardwareVolume: true });
    h.state.volume = 30;
    h.scheduler.updateVolume();
    const gain = (h.scheduler as any).gainNode;
    expect(gain.gain.value).toBe(1.0);
  });

  it.each([
    ["direct", false, Math.pow(0.5, 1.5)],
    ["media-element", false, Math.pow(0.5, 1.5)],
    ["direct", true, 1],
  ] as const)(
    "silences %s output while pairing holds it (hardware volume: %s)",
    (outputMode, useHardwareVolume, resumed) => {
      const h = setup({
        outputMode,
        useHardwareVolume,
        ownsAudioElement: outputMode === "media-element",
      });
      const gain = (h.scheduler as any).gainNode;
      h.state.outputHeld = true;
      h.scheduler.updateVolume();
      expect(gain.gain.value).toBe(0);

      // A volume change or unmute meanwhile only applies after the hold.
      h.state.muted = true;
      h.state.muted = false;
      h.state.volume = 50;
      h.scheduler.updateVolume();
      expect(gain.gain.value).toBe(0);

      const ramp = vi.spyOn(gain.gain, "setTargetAtTime");
      h.state.outputHeld = false;
      h.scheduler.updateVolume();
      expect(gain.gain.value).toBeCloseTo(resumed, 6);
      expect(ramp).toHaveBeenCalledOnce();
    },
  );

  it("starts silent when its AudioContext is created during the hold", () => {
    const { scheduler, state } = createScheduler();
    state.outputHeld = true;
    const connect = vi
      .spyOn(FakeGainNode.prototype, "connect")
      .mockImplementation(function (this: FakeGainNode) {
        // A ramp from full volume would let the first audio through.
        expect(this.gain.value).toBe(0);
      });
    scheduler.initAudioContext();
    expect(connect).toHaveBeenCalledOnce();
    expect((scheduler as any).gainNode.gain.value).toBe(0);
  });
});

describe("AudioScheduler syncDelay clamping", () => {
  it("clamps sync delay to the 5000ms maximum", () => {
    const h = setup({ syncDelayMs: 99999 });
    expect(h.scheduler.getSyncDelayMs()).toBe(5000);
  });
});
