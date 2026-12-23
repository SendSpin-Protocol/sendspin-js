/**
 * Audio scheduler for synchronized playback.
 *
 * Handles Web Audio API scheduling, sync correction, AudioContext management,
 * volume control, and output routing. Receives pre-decoded audio chunks
 * (DecodedAudioChunk) from SendspinCore and schedules them for playback.
 */

import type {
  AudioOutputMode,
  CorrectionMode,
  CorrectionThresholds,
  DecodedAudioChunk,
  SendspinStorage,
} from "../types.js";
import type { AudioBufferQueueItem } from "../internal-types.js";
import type { StateManager } from "../core/state-manager.js";
import type { SendspinTimeFilter } from "../core/time-filter.js";
import { ClockSource } from "./clock-source.js";
import {
  RecorrectionMonitor,
  RECORRECTION_CUTOVER_GUARD_SEC,
} from "./recorrection-monitor.js";
import { OutputBufferEstimate } from "./output-buffer-estimate.js";
import { OutputLatencyTracker } from "./output-latency-tracker.js";
import {
  getUnreportedOutputLatencyMs,
  reportsContextTimeAtRenderPosition,
} from "./platform-output-latency.js";
import { clampSyncDelayMs } from "../sync-delay.js";

// Sync correction constants
const SAMPLE_CORRECTION_FADE_LEN = 8;
const SAMPLE_CORRECTION_TARGET_BLEND_SUM = 1.0;
const SAMPLE_CORRECTION_FADE_STRENGTH = Math.min(
  1,
  (2 * SAMPLE_CORRECTION_TARGET_BLEND_SUM) / SAMPLE_CORRECTION_FADE_LEN,
);
const SAMPLE_CORRECTION_FADE_ALPHAS = new Float32Array(
  SAMPLE_CORRECTION_FADE_LEN,
);
for (let f = 0; f < SAMPLE_CORRECTION_FADE_LEN; f++) {
  SAMPLE_CORRECTION_FADE_ALPHAS[f] =
    ((SAMPLE_CORRECTION_FADE_LEN - f) / (SAMPLE_CORRECTION_FADE_LEN + 1)) *
    SAMPLE_CORRECTION_FADE_STRENGTH;
}
// Playback-rate correction tiers, both within the ±0.5% spec cap (inaudible).
const RATE_CORRECTION_SOFT = 0.003;
const RATE_CORRECTION_FIRM = 0.005;

// EMA weight for the sync error. Lower smooths clock noise but slows drift response. Exported only for tests.
export const SYNC_ERROR_ALPHA = 0.05;
const SCHEDULE_HORIZON_PRECISE_SEC = 20;
const SCHEDULE_HORIZON_GOOD_SEC = 8;
const SCHEDULE_HORIZON_POOR_SEC = 4;
const CAST_SCHEDULE_HORIZON_SEC = 1.5;
const SCHEDULE_HORIZON_PRECISE_ERROR_MS = 2;
const SCHEDULE_HORIZON_GOOD_ERROR_MS = 8;
const SCHEDULE_REFILL_THRESHOLD_FRACTION = 0.5;
const SCHEDULE_REFILL_MIN_THRESHOLD_SEC = 0.1;
const SCHEDULE_REFILL_MAX_THRESHOLD_SEC = 5;
// Covers output latency and decode time on top of the scheduling horizon.
const DECODE_LEAD_MARGIN_SEC = 1;
// How soon a cutover starts new audio when none is kept to follow.
const CUTOVER_MIN_LEAD_SEC = 0.01;

const VOLUME_RAMP_TIME_CONSTANT_SEC = 0.015;

export function perceptualGain(volume: number): number {
  return Math.pow(volume / 100, 1.5);
}

export interface AudioSchedulerOptions {
  stateManager: StateManager;
  timeFilter: SendspinTimeFilter;
  outputMode?: AudioOutputMode;
  audioElement?: HTMLAudioElement;
  isAndroid?: boolean;
  isCastRuntime?: boolean;
  ownsAudioElement?: boolean;
  silentAudioSrc?: string;
  syncDelayMs?: number;
  useHardwareVolume?: boolean;
  correctionMode?: CorrectionMode;
  storage?: SendspinStorage | null;
  useOutputLatencyCompensation?: boolean;
  correctionThresholds?: Partial<
    Record<CorrectionMode, Partial<CorrectionThresholds>>
  >;
  /** @internal */
  onOutputBufferChange?: () => void;
}

const DEFAULT_CORRECTION_THRESHOLDS: Record<
  CorrectionMode,
  CorrectionThresholds
> = {
  sync: {
    resyncAboveMs: 200,
    rate2AboveMs: 35,
    rate1AboveMs: 8,
    samplesBelowMs: 8,
    deadbandBelowMs: 1,
    enableRecorrectionMonitor: true,
  },
  quality: {
    resyncAboveMs: 35,
    rate2AboveMs: Infinity,
    rate1AboveMs: Infinity,
    samplesBelowMs: 35,
    deadbandBelowMs: 1,
    enableRecorrectionMonitor: false,
  },
  "quality-local": {
    resyncAboveMs: 600,
    rate2AboveMs: Infinity,
    rate1AboveMs: Infinity,
    samplesBelowMs: 0,
    deadbandBelowMs: 5,
    enableRecorrectionMonitor: false,
  },
};

export class AudioScheduler {
  private audioContext: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private streamDestination: MediaStreamAudioDestinationNode | null = null;
  private audioBufferQueue: AudioBufferQueueItem[] = [];
  private scheduledSources: {
    source: AudioBufferSourceNode;
    startTime: number;
    endTime: number;
    buffer: AudioBuffer;
    serverTime: number;
    generation: number;
  }[] = [];

  private nextPlaybackTime: number = 0;
  private nextScheduleTime: number = 0;
  private lastScheduledServerTime: number = 0;

  private currentSyncErrorMs: number = 0;
  private smoothedSyncErrorMs: number = 0;
  private resyncCount: number = 0;
  private currentPlaybackRate: number = 1.0;
  private currentCorrectionMethod: "none" | "samples" | "rate" | "resync" =
    "none";
  private lastSamplesAdjusted: number = 0;

  private _correctionMode: CorrectionMode = "sync";
  private correctionThresholds: Record<CorrectionMode, CorrectionThresholds>;

  private _lastStatusLogMs: number = 0;
  private _intervalResyncCount: number = 0;

  // Controls reported and platform fallback output latency compensation.
  private useOutputLatencyCompensation: boolean;
  // Accounts for output delay omitted by iOS WebKit latency APIs.
  private unreportedOutputLatencySec: number;
  // On Apple WebKit and Firefox, getOutputTimestamp() aged to now lands on the render position, not the playout position.
  private contextTimeAtRenderPosition = reportsContextTimeAtRenderPosition();
  private scheduleTimeout: ReturnType<typeof setTimeout> | null = null;
  /** @internal Called each time a scheduled chunk finishes playing. */
  onSourceEnded?: () => void;
  private refillTimeout: ReturnType<typeof setTimeout> | null = null;
  private queueProcessScheduled = false;

  // Sub-modules
  private clockSource = new ClockSource();
  private recorrectionMonitor: RecorrectionMonitor;
  private latencyTracker: OutputLatencyTracker;
  private outputBuffer = new OutputBufferEstimate();
  private onOutputBufferChange?: () => void;

  private stateManager: StateManager;
  private timeFilter: SendspinTimeFilter;
  private outputMode: AudioOutputMode;
  private audioElement?: HTMLAudioElement;
  private isAndroid: boolean;
  private isCastRuntime: boolean;
  private ownsAudioElement: boolean;
  private silentAudioSrc?: string;
  private syncDelayMs: number;
  private useHardwareVolume: boolean;

  constructor(options: AudioSchedulerOptions) {
    this.stateManager = options.stateManager;
    this.timeFilter = options.timeFilter;
    this.outputMode = options.outputMode ?? "direct";
    this.audioElement = options.audioElement;
    this.isAndroid = options.isAndroid ?? false;
    this.isCastRuntime = options.isCastRuntime ?? false;
    this.ownsAudioElement = options.ownsAudioElement ?? false;
    this.silentAudioSrc = options.silentAudioSrc;
    this.syncDelayMs = clampSyncDelayMs(options.syncDelayMs ?? 0);
    this.useHardwareVolume = options.useHardwareVolume ?? false;
    this._correctionMode = options.correctionMode ?? "sync";
    this.useOutputLatencyCompensation =
      options.useOutputLatencyCompensation ?? true;
    this.unreportedOutputLatencySec = this.useOutputLatencyCompensation
      ? getUnreportedOutputLatencyMs() / 1000
      : 0;

    // Merge user-provided threshold overrides with defaults
    this.correctionThresholds = { ...DEFAULT_CORRECTION_THRESHOLDS };
    const thresholdOverrides = options.correctionThresholds;
    if (thresholdOverrides) {
      for (const mode of Object.keys(thresholdOverrides) as CorrectionMode[]) {
        const overrides = thresholdOverrides[mode];
        if (overrides) {
          this.correctionThresholds[mode] = {
            ...DEFAULT_CORRECTION_THRESHOLDS[mode],
            ...overrides,
          };
        }
      }
    }

    this.latencyTracker = new OutputLatencyTracker(options.storage ?? null);
    this.onOutputBufferChange = options.onOutputBufferChange;
    if (this.isCastRuntime) {
      this.clockSource.disableTimestampPromotion();
    }
    this.clockSource.onPromotion(() => {
      if (
        this.audioBufferQueue.length > 0 ||
        this.scheduledSources.length > 0
      ) {
        this.scheduleQueueProcessing();
      }
    });
    this.recorrectionMonitor = new RecorrectionMonitor(() =>
      this.checkRecorrection(),
    );
  }

  get correctionMode(): CorrectionMode {
    return this._correctionMode;
  }

  setCorrectionMode(mode: CorrectionMode): void {
    this._correctionMode = mode;
    if (!this.correctionThresholds[mode].enableRecorrectionMonitor) {
      this.recorrectionMonitor.stop();
    } else {
      this.recorrectionMonitor.start();
    }
  }

  private get usesRecorrectionMonitor(): boolean {
    return this.correctionThresholds[this._correctionMode]
      .enableRecorrectionMonitor;
  }

  /**
   * Smoothed baseLatency + outputLatency in seconds: how long audio handed to
   * the renderer takes to reach the output port. Read on every scheduling pass
   * (even with compensation disabled) because the clock source needs it to keep
   * both of its clocks in the render-clock domain.
   */
  private measurePlayoutLatencySec(): number {
    if (this.readOutputBuffer()) this.onOutputBufferChange?.();
    return this.latencyTracker.getSmoothedUs(this.audioContext) / 1_000_000;
  }

  private readOutputBuffer(): boolean {
    // Browsers report 0 or a stale latency while the context is not running.
    if (this.audioContext?.state !== "running") return false;
    return this.outputBuffer.add(
      this.latencyTracker.getRawUs(this.audioContext),
      this.audioContext.currentTime,
    );
  }

  /** @internal Estimated audio in ms that keeps playing after all sources stop. */
  measureOutputBufferMs(): number {
    // Also read here, since nothing is scheduled between streams.
    this.readOutputBuffer();
    return (
      Math.ceil(Math.round(this.outputBuffer.us) / 1000) +
      getUnreportedOutputLatencyMs()
    );
  }

  private getTargetScheduledHorizonSec(): number {
    if (this.isCastRuntime) {
      return CAST_SCHEDULE_HORIZON_SEC;
    }
    const errorMs = this.timeFilter.error / 1000;
    if (errorMs < SCHEDULE_HORIZON_PRECISE_ERROR_MS)
      return SCHEDULE_HORIZON_PRECISE_SEC;
    if (errorMs <= SCHEDULE_HORIZON_GOOD_ERROR_MS)
      return SCHEDULE_HORIZON_GOOD_SEC;
    return SCHEDULE_HORIZON_POOR_SEC;
  }

  /** @internal How far ahead of its server timestamp a chunk must be decoded to fill the scheduling horizon. */
  getDecodeLeadSec(): number {
    return (
      this.getTargetScheduledHorizonSec() +
      this.syncDelayMs / 1000 +
      DECODE_LEAD_MARGIN_SEC
    );
  }

  /**
   * @internal Whether a chunk that is not decoded yet can still play. While
   * buffered audio is playing the chunk follows it, even when that audio runs
   * late. Otherwise its start, less the output delay, must still be ahead.
   */
  canStillPlay(serverTimeUs: number, serverNowUs: number): boolean {
    if (
      this.measureBufferedPlaybackRunwaySec() > 0 &&
      this.nextPlaybackTime !== 0
    ) {
      return true;
    }
    return serverTimeUs - serverNowUs >= this.syncDelayMs * 1000;
  }

  private getScheduledAheadSec(currentTimeSec: number): number {
    let farthest = this.nextScheduleTime;
    for (const entry of this.scheduledSources) {
      if (entry.endTime > farthest) farthest = entry.endTime;
    }
    return farthest <= 0 ? 0 : Math.max(0, farthest - currentTimeSec);
  }

  private resetScheduledPlaybackState(_reason?: string): void {
    this.nextPlaybackTime = 0;
    this.nextScheduleTime = 0;
    this.lastScheduledServerTime = 0;
    this.recorrectionMonitor.clearMinScheduleTime();
    this.recorrectionMonitor.clearHardResyncCooldown();
    this.clockSource.pendingCutover = false;
    this.recorrectionMonitor.resetCheckState();
    this.resetSyncErrorEma();
    this.currentSyncErrorMs = 0;
    this.currentPlaybackRate = 1.0;
    this.currentCorrectionMethod = "none";
    this.lastSamplesAdjusted = 0;
    this._lastStatusLogMs = 0;
    this._intervalResyncCount = 0;
  }

  private pruneExpiredScheduledSources(currentTimeSec: number): void {
    if (this.scheduledSources.length === 0) return;
    this.scheduledSources = this.scheduledSources.filter(
      (entry) => entry.endTime > currentTimeSec,
    );
    if (this.scheduledSources.length === 0) {
      this.resetScheduledPlaybackState("no scheduled audio ahead");
    }
  }

  private performGuardedCutover(
    _reason: "recorrection" | "delay-change",
    options: { incrementResyncCount?: boolean; markCooldown?: boolean } = {},
  ): void {
    if (!this.audioContext) return;
    const incrementResyncCount = options.incrementResyncCount ?? false;
    const markCooldown = options.markCooldown ?? true;
    const nowMs = performance.now();
    const currentTime = this.audioContext.currentTime;
    if (incrementResyncCount) {
      this.resyncCount++;
      this._intervalResyncCount++;
    }
    this.resetSyncErrorEma();
    this.currentCorrectionMethod = "resync";
    this.lastSamplesAdjusted = 0;
    this.currentPlaybackRate = 1.0;
    const { keptTailEndTimeSec } = this.cutScheduledSources(
      currentTime + RECORRECTION_CUTOVER_GUARD_SEC,
    );
    if (keptTailEndTimeSec > currentTime) {
      // New audio follows the kept audio, which can end before the guard does.
      this.recorrectionMonitor.clearMinScheduleTime();
    } else {
      this.recorrectionMonitor.setMinScheduleTime(
        currentTime + CUTOVER_MIN_LEAD_SEC,
      );
    }
    this.nextPlaybackTime = 0;
    this.nextScheduleTime = 0;
    this.lastScheduledServerTime = 0;
    this.recorrectionMonitor.resetCheckState();
    if (markCooldown) this.recorrectionMonitor.markRecorrection(nowMs);
    this.recorrectionMonitor.noteHardResync(nowMs);
    this.processAudioQueue();
  }

  private checkRecorrection(): void {
    if (!this.usesRecorrectionMonitor) {
      this.recorrectionMonitor.resetCheckState();
      return;
    }
    if (!this.audioContext || this.audioContext.state !== "running") {
      this.recorrectionMonitor.resetCheckState();
      return;
    }
    if (
      !this.timeFilter.is_synchronized ||
      !this.stateManager.isPlaying ||
      this.nextPlaybackTime === 0 ||
      this.lastScheduledServerTime === 0
    ) {
      this.recorrectionMonitor.resetCheckState();
      return;
    }

    const playoutLatencySec = this.measurePlayoutLatencySec();
    const { audioContextTimeSec, audioContextRawTimeSec, nowMs, nowUs } =
      this.clockSource.getTimingSnapshot(
        this.audioContext,
        this.contextTimeAtRenderPosition ? 0 : playoutLatencySec,
      );
    this.pruneExpiredScheduledSources(audioContextRawTimeSec);
    if (this.getScheduledAheadSec(audioContextRawTimeSec) <= 0) {
      this.recorrectionMonitor.resetCheckState();
      if (this.audioBufferQueue.length > 0) this.processAudioQueue();
      return;
    }

    const outputLatencySec = this.useOutputLatencyCompensation
      ? playoutLatencySec
      : 0;
    const targetPlaybackTime = this.computeTargetPlaybackTime(
      this.lastScheduledServerTime,
      audioContextTimeSec,
      nowUs,
      outputLatencySec,
    );
    const syncErrorMs = (this.nextPlaybackTime - targetPlaybackTime) * 1000;
    const smoothedSyncErrorMs = this.applySyncErrorEma(syncErrorMs);

    if (
      this.recorrectionMonitor.shouldRecorrect(
        Math.abs(smoothedSyncErrorMs),
        syncErrorMs,
        nowMs,
      )
    ) {
      this.performGuardedCutover("recorrection", {
        incrementResyncCount: true,
        markCooldown: true,
      });
    }
  }

  getSyncDelayMs(): number {
    return this.syncDelayMs;
  }

  setSyncDelay(delayMs: number): void {
    const sanitized = clampSyncDelayMs(delayMs);
    const delta = sanitized - this.syncDelayMs;
    this.syncDelayMs = sanitized;
    if (delta === 0) return;
    if (!this.audioContext || this.audioContext.state !== "running") return;
    if (!this.stateManager.isPlaying) return;
    if (
      this.scheduledSources.length === 0 &&
      this.audioBufferQueue.length === 0 &&
      this.nextPlaybackTime === 0
    )
      return;
    this.performGuardedCutover("delay-change", {
      incrementResyncCount: false,
      markCooldown: true,
    });
  }

  get syncInfo(): {
    clockDriftPercent: number;
    syncErrorMs: number;
    resyncCount: number;
    outputLatencyMs: number;
    playbackRate: number;
    correctionMethod: "none" | "samples" | "rate" | "resync";
    samplesAdjusted: number;
    correctionMode: CorrectionMode;
    browserBaseLatencyMs: number | null;
    browserOutputLatencyMs: number | null;
  } {
    const toMs = (sec: number | undefined) =>
      sec === undefined ? null : sec * 1000;
    return {
      clockDriftPercent: this.timeFilter.drift * 100,
      syncErrorMs: this.currentSyncErrorMs,
      resyncCount: this.resyncCount,
      outputLatencyMs:
        this.latencyTracker.getRawUs(this.audioContext) / 1000 +
        this.unreportedOutputLatencySec * 1000,
      playbackRate: this.currentPlaybackRate,
      correctionMethod: this.currentCorrectionMethod,
      samplesAdjusted: this.lastSamplesAdjusted,
      correctionMode: this._correctionMode,
      browserBaseLatencyMs: toMs(this.audioContext?.baseLatency),
      browserOutputLatencyMs: toMs(this.audioContext?.outputLatency),
    };
  }

  private emitStatusLog(nowMs: number): void {
    if (this._lastStatusLogMs !== 0 && nowMs - this._lastStatusLogMs < 10_000)
      return;
    this._lastStatusLogMs = nowMs;

    let corr: string;
    switch (this.currentCorrectionMethod) {
      case "rate":
        corr = `rate@${this.currentPlaybackRate}`;
        break;
      case "samples":
        corr = `samples:${this.lastSamplesAdjusted}`;
        break;
      default:
        corr = this.currentCorrectionMethod;
    }

    const queueDepth =
      this.audioBufferQueue.length + this.scheduledSources.length;
    const aheadSec = this.audioContext
      ? this.getScheduledAheadSec(this.audioContext.currentTime)
      : 0;

    let clock: string;
    if (this.clockSource.timestampPromotionDisabled) {
      clock = "estimated(cast-disabled)";
    } else if (this.clockSource.active === "timestamp") {
      clock = `timestamp(good:${this.clockSource.timestampGoodSamples})`;
    } else if (this.clockSource.lastRejectReason) {
      clock = `estimated(reject:"${this.clockSource.lastRejectReason}")`;
    } else {
      clock = "estimated";
    }

    const tf = this.timeFilter.is_synchronized
      ? `synced(err=${(this.timeFilter.error / 1000).toFixed(1)}ms,drift=${this.timeFilter.drift.toFixed(3)},n=${this.timeFilter.count})`
      : `pending(n=${this.timeFilter.count})`;

    const smoothedLatUs = this.latencyTracker.getSmoothedUs(this.audioContext);
    const latMs = Math.round(
      smoothedLatUs / 1000 + this.unreportedOutputLatencySec * 1000,
    );

    console.log(
      `Sendspin: sync=${this.smoothedSyncErrorMs >= 0 ? "+" : ""}${this.smoothedSyncErrorMs.toFixed(1)}ms` +
        ` corr=${corr} q=${queueDepth}/${aheadSec.toFixed(1)}s resyncs=${this._intervalResyncCount}` +
        ` clock=${clock} tf=${tf} lat=${latMs}ms mode=${this._correctionMode}` +
        ` ctx=${this.audioContext?.state ?? "null"} gen=${this.stateManager.streamGeneration}`,
    );
    this._intervalResyncCount = 0;
  }

  private applySyncErrorEma(inputMs: number): number {
    this.currentSyncErrorMs = inputMs;
    this.smoothedSyncErrorMs =
      SYNC_ERROR_ALPHA * inputMs +
      (1 - SYNC_ERROR_ALPHA) * this.smoothedSyncErrorMs;
    return this.smoothedSyncErrorMs;
  }

  private resetSyncErrorEma(): void {
    this.smoothedSyncErrorMs = 0;
  }

  private copyBuffer(buffer: AudioBuffer): AudioBuffer {
    if (!this.audioContext) return buffer;
    const newBuffer = this.audioContext.createBuffer(
      buffer.numberOfChannels,
      buffer.length,
      buffer.sampleRate,
    );
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      newBuffer.getChannelData(ch).set(buffer.getChannelData(ch));
    }
    return newBuffer;
  }

  private adjustBufferSamples(
    buffer: AudioBuffer,
    samplesToAdjust: number,
  ): AudioBuffer {
    if (!this.audioContext || samplesToAdjust === 0 || buffer.length < 2)
      return this.copyBuffer(buffer);
    const channels = buffer.numberOfChannels;
    const len = buffer.length;
    const sampleRate = buffer.sampleRate;
    try {
      if (samplesToAdjust > 0) {
        const newBuffer = this.audioContext.createBuffer(
          channels,
          len + 1,
          sampleRate,
        );
        for (let ch = 0; ch < channels; ch++) {
          const oldData = buffer.getChannelData(ch);
          const newData = newBuffer.getChannelData(ch);
          newData[0] = oldData[0];
          const insertedSample = (oldData[0] + oldData[1]) / 2;
          newData[1] = insertedSample;
          newData.set(oldData.subarray(1), 2);
          for (let f = 0; f < SAMPLE_CORRECTION_FADE_LEN; f++) {
            const pos = 2 + f;
            if (pos >= newData.length) break;
            const alpha = SAMPLE_CORRECTION_FADE_ALPHAS[f];
            newData[pos] = newData[pos] * (1 - alpha) + insertedSample * alpha;
          }
        }
        return newBuffer;
      } else {
        const newBuffer = this.audioContext.createBuffer(
          channels,
          len - 1,
          sampleRate,
        );
        for (let ch = 0; ch < channels; ch++) {
          const oldData = buffer.getChannelData(ch);
          const newData = newBuffer.getChannelData(ch);
          newData.set(oldData.subarray(0, len - 2));
          const replacementSample = (oldData[len - 2] + oldData[len - 1]) / 2;
          newData[len - 2] = replacementSample;
          for (let f = 0; f < SAMPLE_CORRECTION_FADE_LEN; f++) {
            const pos = len - 3 - f;
            if (pos < 0) break;
            const alpha = SAMPLE_CORRECTION_FADE_ALPHAS[f];
            newData[pos] =
              newData[pos] * (1 - alpha) + replacementSample * alpha;
          }
        }
        return newBuffer;
      }
    } catch (e) {
      console.error("Sendspin: adjustBufferSamples error:", e);
      return buffer;
    }
  }

  initAudioContext(): void {
    if (this.audioContext) return;
    if (this.outputMode === "media-element" && this.ownsAudioElement) {
      this.audioElement = document.createElement("audio");
      this.audioElement.style.display = "none";
      document.body.appendChild(this.audioElement);
    }
    if ((navigator as any).audioSession) {
      (navigator as any).audioSession.type = "playback";
    }
    const streamSampleRate =
      this.stateManager.currentStreamFormat?.sample_rate || 48000;
    this.audioContext = new AudioContext({ sampleRate: streamSampleRate });
    this.gainNode = this.audioContext.createGain();
    this.gainNode.gain.value = this.targetGain();
    const audioElement = this.audioElement;
    if (this.outputMode === "direct") {
      this.gainNode.connect(this.audioContext.destination);
    } else {
      if (!audioElement)
        throw new Error("Media-element output requires an audio element.");
      if (this.isAndroid && this.silentAudioSrc) {
        this.gainNode.connect(this.audioContext.destination);
        audioElement.src = this.silentAudioSrc;
        audioElement.loop = true;
        audioElement.muted = false;
        audioElement.volume = 1.0;
        audioElement.play().catch((e) => {
          console.warn("Sendspin: Audio autoplay blocked:", e);
        });
      } else {
        this.streamDestination =
          this.audioContext.createMediaStreamDestination();
        this.gainNode.connect(this.streamDestination);
        audioElement.srcObject = this.streamDestination.stream;
        audioElement.volume = 1.0;
        audioElement.play().catch((e) => {
          console.warn("Sendspin: Audio autoplay blocked:", e);
        });
      }
    }
    if (this.usesRecorrectionMonitor) this.recorrectionMonitor.start();
  }

  async resumeAudioContext(): Promise<void> {
    if (this.audioContext && this.audioContext.state === "suspended") {
      await this.audioContext.resume();
      console.log("Sendspin: AudioContext resumed");
      if (this.audioBufferQueue.length > 0) this.scheduleQueueProcessing();
      if (this.usesRecorrectionMonitor) this.recorrectionMonitor.start();
    }
  }

  private cutScheduledSources(cutoffTime: number): {
    requeuedCount: number;
    cutCount: number;
    keptTailEndTimeSec: number;
  } {
    if (!this.audioContext)
      return { requeuedCount: 0, cutCount: 0, keptTailEndTimeSec: 0 };
    const stopTime = Math.max(cutoffTime, this.audioContext.currentTime);
    let requeued = 0,
      cutCount = 0,
      keptTailEndTimeSec = 0;
    this.scheduledSources = this.scheduledSources.filter((entry) => {
      if (entry.startTime < stopTime) {
        keptTailEndTimeSec = Math.max(keptTailEndTimeSec, entry.endTime);
        return true;
      }
      try {
        entry.source.onended = null;
        entry.source.stop(stopTime);
      } catch {
        /* ignore */
      }
      this.audioBufferQueue.push({
        buffer: entry.buffer,
        serverTime: entry.serverTime,
        generation: entry.generation,
      });
      requeued++;
      cutCount++;
      return false;
    });
    // Requeued sources predate the chunks still queued, and a cut from the drain
    // loop lands after that loop's own sort.
    if (requeued > 0) {
      this.audioBufferQueue.sort((a, b) => a.serverTime - b.serverTime);
    }
    return { requeuedCount: requeued, cutCount, keptTailEndTimeSec };
  }

  private targetGain(): number {
    if (this.stateManager.outputHeld) return 0;
    if (this.useHardwareVolume) return 1;
    return this.stateManager.muted
      ? 0
      : perceptualGain(this.stateManager.volume);
  }

  updateVolume(): void {
    if (!this.gainNode) return;
    const target = this.targetGain();
    if (this.audioContext) {
      this.gainNode.gain.setTargetAtTime(
        target,
        this.audioContext.currentTime,
        VOLUME_RAMP_TIME_CONSTANT_SEC,
      );
    } else {
      this.gainNode.gain.value = target;
    }
  }

  measureBufferedPlaybackRunwaySec(): number {
    if (!this.audioContext) return 0;
    const currentTimeSec = this.audioContext.currentTime;
    this.pruneExpiredScheduledSources(currentTimeSec);
    const scheduledAheadSec = this.getScheduledAheadSec(currentTimeSec);
    const queuedAheadSec = this.audioBufferQueue.reduce(
      (totalSec, chunk) => totalSec + chunk.buffer.duration,
      0,
    );
    return Math.max(0, scheduledAheadSec + queuedAheadSec);
  }

  private cancelScheduledRefill(): void {
    if (this.refillTimeout !== null) {
      clearTimeout(this.refillTimeout);
      this.refillTimeout = null;
    }
  }

  private getScheduledRefillThresholdSec(
    targetScheduledHorizonSec: number,
  ): number {
    return Math.max(
      SCHEDULE_REFILL_MIN_THRESHOLD_SEC,
      Math.min(
        SCHEDULE_REFILL_MAX_THRESHOLD_SEC,
        targetScheduledHorizonSec * SCHEDULE_REFILL_THRESHOLD_FRACTION,
      ),
    );
  }

  private scheduleQueueRefill(targetScheduledHorizonSec: number): void {
    this.cancelScheduledRefill();
    if (
      !this.audioContext ||
      this.audioContext.state !== "running" ||
      !this.stateManager.isPlaying ||
      this.audioBufferQueue.length === 0
    )
      return;
    const currentTimeSec = this.audioContext.currentTime;
    this.pruneExpiredScheduledSources(currentTimeSec);
    const scheduledAheadSec = this.getScheduledAheadSec(currentTimeSec);
    const refillThresholdSec = this.getScheduledRefillThresholdSec(
      targetScheduledHorizonSec,
    );
    if (scheduledAheadSec <= refillThresholdSec) {
      this.scheduleQueueProcessing();
      return;
    }
    const delayMs = (scheduledAheadSec - refillThresholdSec) * 1000;
    const runRefill = () => {
      this.refillTimeout = null;
      if (
        !this.audioContext ||
        this.audioContext.state !== "running" ||
        !this.stateManager.isPlaying ||
        this.audioBufferQueue.length === 0
      )
        return;
      this.scheduleQueueProcessing();
    };
    if (typeof globalThis.setTimeout === "function") {
      this.refillTimeout = globalThis.setTimeout(runRefill, delayMs);
      return;
    }
    this.refillTimeout = null;
    if (
      typeof (globalThis as unknown as { queueMicrotask?: unknown })
        .queueMicrotask === "function"
    ) {
      (
        globalThis as unknown as { queueMicrotask: (cb: () => void) => void }
      ).queueMicrotask(runRefill);
      return;
    }
    void Promise.resolve().then(runRefill);
  }

  private scheduleQueueProcessing(): void {
    this.cancelScheduledRefill();
    if (this.queueProcessScheduled) return;
    this.queueProcessScheduled = true;
    if (typeof globalThis.setTimeout === "function") {
      this.scheduleTimeout = globalThis.setTimeout(() => {
        this.scheduleTimeout = null;
        this.queueProcessScheduled = false;
        this.processAudioQueue();
      }, 15);
      return;
    }
    const run = () => {
      this.queueProcessScheduled = false;
      this.processAudioQueue();
    };
    if (
      typeof (globalThis as unknown as { queueMicrotask?: unknown })
        .queueMicrotask === "function"
    ) {
      (
        globalThis as unknown as { queueMicrotask: (cb: () => void) => void }
      ).queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  handleDecodedChunk(chunk: DecodedAudioChunk): void {
    if (!this.audioContext || !this.gainNode) {
      console.warn("Sendspin: Received audio chunk but no audio context");
      return;
    }
    if (!this.stateManager.isChunkLive(chunk.generation, chunk.serverTimeUs))
      return;
    const numChannels = chunk.samples.length;
    const numFrames = chunk.samples[0].length;
    const audioBuffer = this.audioContext.createBuffer(
      numChannels,
      numFrames,
      chunk.sampleRate,
    );
    for (let ch = 0; ch < numChannels; ch++)
      audioBuffer.getChannelData(ch).set(chunk.samples[ch]);
    this.audioBufferQueue.push({
      buffer: audioBuffer,
      serverTime: chunk.serverTimeUs,
      generation: chunk.generation,
    });
    this.scheduleQueueProcessing();
  }

  processAudioQueue(): void {
    this.cancelScheduledRefill();
    if (!this.audioContext || !this.gainNode) return;
    if (this.audioContext.state !== "running") return;

    this.audioBufferQueue = this.audioBufferQueue.filter((chunk) =>
      this.stateManager.isChunkLive(chunk.generation, chunk.serverTime),
    );
    this.audioBufferQueue.sort((a, b) => a.serverTime - b.serverTime);
    if (!this.timeFilter.is_synchronized) return;

    const playoutLatencySec = this.measurePlayoutLatencySec();
    const {
      audioContextTimeSec: audioContextTime,
      audioContextRawTimeSec,
      nowMs,
      nowUs,
    } = this.clockSource.getTimingSnapshot(
      this.audioContext,
      this.contextTimeAtRenderPosition ? 0 : playoutLatencySec,
    );
    this.pruneExpiredScheduledSources(audioContextRawTimeSec);

    const outputLatencySec = this.useOutputLatencyCompensation
      ? playoutLatencySec
      : 0;
    const scheduleAdvanceSec =
      this.syncDelayMs / 1000 + this.unreportedOutputLatencySec;
    const targetScheduledHorizonSec = this.getTargetScheduledHorizonSec();

    if (this.usesRecorrectionMonitor) this.recorrectionMonitor.start();

    if (this.clockSource.pendingCutover) {
      this.clockSource.pendingCutover = false;
      if (
        this.scheduledSources.length > 0 ||
        this.nextPlaybackTime !== 0 ||
        this.lastScheduledServerTime !== 0
      ) {
        this.performGuardedCutover("delay-change", {
          incrementResyncCount: false,
          markCooldown: false,
        });
        return;
      }
    }

    while (this.audioBufferQueue.length > 0) {
      const scheduledAheadSec = this.getScheduledAheadSec(
        audioContextRawTimeSec,
      );
      if (
        this.nextPlaybackTime > 0 &&
        scheduledAheadSec >= targetScheduledHorizonSec
      )
        break;

      const chunk = this.audioBufferQueue.shift()!;
      let sourceBuffer = chunk.buffer;
      let playbackTime: number;
      let scheduleTime: number;
      let playbackRate: number;
      let startOffsetSec = 0;
      let followsPlaced = true;

      const targetPlaybackTime = this.computeTargetPlaybackTime(
        chunk.serverTime,
        audioContextTime,
        nowUs,
        outputLatencySec,
      );
      const isTimestamp = this.clockSource.active === "timestamp";

      if (this.nextPlaybackTime === 0 || this.lastScheduledServerTime === 0) {
        this.recorrectionMonitor.armStartupGrace(nowMs, isTimestamp);
        playbackTime = targetPlaybackTime;
        scheduleTime = playbackTime - scheduleAdvanceSec;
        followsPlaced = false;
        playbackRate = 1.0;
      } else {
        const serverGapUs = chunk.serverTime - this.lastScheduledServerTime;
        const serverGapSec = serverGapUs / 1_000_000;

        if (Math.abs(serverGapSec) < 0.1) {
          // Keep the silence the server left before this chunk, in whole frames.
          const gapFrames = Math.round(serverGapSec * chunk.buffer.sampleRate);
          if (gapFrames > 0) {
            const gapSec = gapFrames / chunk.buffer.sampleRate;
            this.nextPlaybackTime += gapSec;
            this.nextScheduleTime += gapSec;
            // Audio placed earlier can fill the gap and run past its end.
            followsPlaced = false;
          }
          const syncErrorSec = this.nextPlaybackTime - targetPlaybackTime;
          const syncErrorMs = syncErrorSec * 1000;
          const correctionErrorMs = this.applySyncErrorEma(syncErrorMs);
          const thresholds = this.correctionThresholds[this._correctionMode];
          const canHardResync = this.recorrectionMonitor.canUseHardResync(
            nowMs,
            isTimestamp,
          );

          if (
            Math.abs(correctionErrorMs) > thresholds.resyncAboveMs &&
            canHardResync
          ) {
            this.audioBufferQueue.unshift(chunk);
            this.performGuardedCutover("recorrection", {
              incrementResyncCount: true,
            });
            return;
          } else if (Math.abs(correctionErrorMs) > thresholds.resyncAboveMs) {
            playbackTime = this.nextPlaybackTime;
            scheduleTime = this.nextScheduleTime;
            playbackRate = Number.isFinite(thresholds.rate2AboveMs)
              ? correctionErrorMs > 0
                ? 1 + RATE_CORRECTION_FIRM
                : 1 - RATE_CORRECTION_FIRM
              : 1.0;
            this.currentCorrectionMethod =
              playbackRate === 1.0 ? "none" : "rate";
            this.lastSamplesAdjusted = 0;
          } else if (Math.abs(correctionErrorMs) < thresholds.deadbandBelowMs) {
            playbackTime = this.nextPlaybackTime;
            scheduleTime = this.nextScheduleTime;
            playbackRate = 1.0;
            this.currentCorrectionMethod = "none";
            this.lastSamplesAdjusted = 0;
          } else if (Math.abs(correctionErrorMs) <= thresholds.samplesBelowMs) {
            playbackTime = this.nextPlaybackTime;
            scheduleTime = this.nextScheduleTime;
            playbackRate = 1.0;
            const samplesToAdjust = correctionErrorMs > 0 ? -1 : 1;
            sourceBuffer = this.adjustBufferSamples(
              chunk.buffer,
              samplesToAdjust,
            );
            this.currentCorrectionMethod = "samples";
            this.lastSamplesAdjusted = samplesToAdjust;
          } else {
            playbackTime = this.nextPlaybackTime;
            scheduleTime = this.nextScheduleTime;
            const absErrorMs = Math.abs(correctionErrorMs);
            if (correctionErrorMs > 0) {
              playbackRate =
                absErrorMs >= thresholds.rate2AboveMs
                  ? 1 + RATE_CORRECTION_FIRM
                  : absErrorMs >= thresholds.rate1AboveMs
                    ? 1 + RATE_CORRECTION_SOFT
                    : 1.0;
            } else {
              playbackRate =
                absErrorMs >= thresholds.rate2AboveMs
                  ? 1 - RATE_CORRECTION_FIRM
                  : absErrorMs >= thresholds.rate1AboveMs
                    ? 1 - RATE_CORRECTION_SOFT
                    : 1.0;
            }
            this.currentCorrectionMethod =
              playbackRate === 1.0 ? "none" : "rate";
            this.lastSamplesAdjusted = 0;
          }
        } else {
          // Gap detected in server timestamps - hard resync (gated on cooldown)
          if (this.recorrectionMonitor.canUseHardResync(nowMs, isTimestamp)) {
            this.recorrectionMonitor.noteHardResync(nowMs);
            this.resyncCount++;
            this._intervalResyncCount++;
            this.cutScheduledSources(targetPlaybackTime - scheduleAdvanceSec);
            // This chunk replaces the older ones the cut put back.
            this.audioBufferQueue = this.audioBufferQueue.filter(
              (queued) => queued.serverTime > chunk.serverTime,
            );
          }
          followsPlaced = false;
          playbackTime = targetPlaybackTime;
          scheduleTime = playbackTime - scheduleAdvanceSec;
          playbackRate = 1.0;
          this.currentCorrectionMethod = "resync";
          this.lastSamplesAdjusted = 0;
        }
      }

      if (!followsPlaced) {
        // Drop backlog the placed audio already covers and trim the chunk
        // overlapping it, so the snap claws back lateness.
        startOffsetSec = this.measurePlacedOverlapSec(chunk, scheduleTime);
        if (startOffsetSec >= chunk.buffer.duration) {
          // The next chunk goes to its own time, since this one may have cut the
          // tail or moved past a gap.
          this.nextPlaybackTime = 0;
          this.nextScheduleTime = 0;
          this.lastScheduledServerTime = 0;
          continue;
        }
        scheduleTime += startOffsetSec;
        playbackTime += startOffsetSec;
        this.recorrectionMonitor.clearMinScheduleTime();
      }

      this.currentPlaybackRate = playbackRate;
      if (scheduleTime < audioContextRawTimeSec) {
        this.nextPlaybackTime = 0;
        this.nextScheduleTime = 0;
        this.lastScheduledServerTime = 0;
        continue;
      }

      const source = this.audioContext.createBufferSource();
      source.buffer = sourceBuffer;
      source.playbackRate.value = playbackRate;
      source.connect(this.gainNode);
      source.start(scheduleTime, startOffsetSec);

      const actualDuration =
        (sourceBuffer.duration - startOffsetSec) / playbackRate;
      this.nextPlaybackTime = playbackTime + actualDuration;
      this.nextScheduleTime = scheduleTime + actualDuration;
      this.lastScheduledServerTime =
        chunk.serverTime + chunk.buffer.duration * 1_000_000;

      const scheduledEntry = {
        source,
        startTime: scheduleTime,
        endTime: scheduleTime + actualDuration,
        buffer: chunk.buffer,
        serverTime: chunk.serverTime,
        generation: chunk.generation,
      };
      this.scheduledSources.push(scheduledEntry);
      source.onended = () => {
        const idx = this.scheduledSources.indexOf(scheduledEntry);
        if (idx > -1) this.scheduledSources.splice(idx, 1);
        if (this.scheduledSources.length === 0) {
          this.resetScheduledPlaybackState("all scheduled audio ended");
          if (this.audioBufferQueue.length > 0) this.processAudioQueue();
        }
        this.onSourceEnded?.();
      };
    }
    this.scheduleQueueRefill(targetScheduledHorizonSec);
    this.emitStatusLog(nowMs);
  }

  /**
   * How much of the chunk's start is over before the placed audio ahead of it
   * ends, or was already placed. Audio from later in the stream doesn't count.
   */
  private measurePlacedOverlapSec(
    chunk: AudioBufferQueueItem,
    scheduleTime: number,
  ): number {
    const minScheduleTimeSec = this.recorrectionMonitor.minScheduleTimeSec;
    let overlapSec = Math.max(0, (minScheduleTimeSec ?? 0) - scheduleTime);
    for (const entry of this.scheduledSources) {
      if (entry.serverTime > chunk.serverTime) continue;
      const coveredSec =
        (entry.serverTime - chunk.serverTime) / 1_000_000 +
        entry.buffer.duration;
      overlapSec = Math.max(
        overlapSec,
        entry.endTime - scheduleTime,
        coveredSec,
      );
    }
    return overlapSec;
  }

  /**
   * AudioContext time at which a chunk must be started so its first sample
   * leaves the audio output port at the instant the server stamped it for.
   *
   * `audioContextTime` is the render clock, the same domain `source.start()`
   * takes; audio handed to the renderer becomes audible one output latency
   * later, so that latency is subtracted. Chunks whose start, after subtracting
   * the output delay and unreported output latency, has already passed are
   * dropped by the caller rather than shifted forward, which would render them
   * late.
   */
  private computeTargetPlaybackTime(
    serverTimeUs: number,
    audioContextTime: number,
    nowUs: number,
    outputLatencySec: number,
  ): number {
    const chunkClientTimeUs = this.timeFilter.computeClientTime(serverTimeUs);
    const deltaSec = (chunkClientTimeUs - nowUs) / 1_000_000;
    return audioContextTime + deltaSec - outputLatencySec;
  }

  startAudioElement(): void {
    if (this.outputMode === "media-element" && this.audioElement?.paused) {
      this.audioElement.play().catch((e) => {
        console.warn("Sendspin: Failed to start audio element:", e);
      });
    }
  }

  stopAudioElement(): void {
    if (
      this.outputMode === "media-element" &&
      this.audioElement &&
      !this.audioElement.paused
    ) {
      this.audioElement.pause();
    }
  }

  clearBuffers(): void {
    this.recorrectionMonitor.fullReset();
    this.cancelScheduledRefill();
    this.scheduledSources.forEach((entry) => {
      try {
        entry.source.stop();
      } catch {
        /* ignore */
      }
    });
    this.scheduledSources = [];
    this.audioBufferQueue = [];
    if (this.scheduleTimeout !== null) {
      clearTimeout(this.scheduleTimeout);
      this.scheduleTimeout = null;
    }
    this.queueProcessScheduled = false;
    this.stateManager.resetStreamAnchors();
    this.resetScheduledPlaybackState();
    this.resyncCount = 0;
    this.latencyTracker.reset();
    this.clockSource.reset();
  }

  /** Drops audio timestamped at or after fromServerTimeUs and keeps the timeline of the audio before it. */
  clearBuffersFrom(fromServerTimeUs: number): void {
    this.audioBufferQueue = this.audioBufferQueue.filter(
      (chunk) => chunk.serverTime < fromServerTimeUs,
    );
    const kept: typeof this.scheduledSources = [];
    for (const entry of this.scheduledSources) {
      if (entry.serverTime < fromServerTimeUs) {
        kept.push(entry);
        continue;
      }
      entry.source.onended = null;
      try {
        entry.source.stop();
      } catch {
        /* ignore */
      }
    }
    this.scheduledSources = kept;
    if (kept.length === 0) {
      this.resetScheduledPlaybackState("cleared from timestamp");
      return;
    }
    if (this.nextPlaybackTime === 0) return;
    const tail = kept.reduce((a, b) => (b.endTime > a.endTime ? b : a));
    this.nextPlaybackTime -= this.nextScheduleTime - tail.endTime;
    this.nextScheduleTime = tail.endTime;
    this.lastScheduledServerTime =
      tail.serverTime + tail.buffer.duration * 1_000_000;
  }

  // Leaves the AudioContext running, since a resumed one can play late or silent on Chromium for Android.
  stop(): void {
    this.clearBuffers();
    this.stopAudioElement();
  }

  close(): void {
    this.clearBuffers();
    if (this.audioContext) {
      this.audioContext.close();
      this.audioContext = null;
    }
    this.outputBuffer.reset();
    this.gainNode = null;
    this.streamDestination = null;
    if (this.outputMode === "media-element" && this.audioElement) {
      this.audioElement.pause();
      this.audioElement.srcObject = null;
      this.audioElement.loop = false;
      this.audioElement.removeAttribute("src");
      this.audioElement.load();
      if (this.ownsAudioElement) {
        this.audioElement.remove();
        this.audioElement = undefined;
      }
    }
  }

  getAudioContext(): AudioContext | null {
    return this.audioContext;
  }
}
