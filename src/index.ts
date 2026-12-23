import { SendspinCore } from "./core/core.js";
import { AudioScheduler } from "./audio/scheduler.js";
import { SILENT_AUDIO_SRC } from "./silent-audio.generated.js";
import type {
  SendspinPlayerConfig,
  SendspinStorage,
  PlayerState,
  StreamFormat,
  SupportedFormat,
  GoodbyeReason,
  ControllerCommand,
  ControllerCommands,
  CorrectionMode,
} from "./types.js";

// Platform detection utilities
function detectIsAndroid(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android/i.test(navigator.userAgent);
}

function detectIsIOS(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function detectIsMobile(): boolean {
  return detectIsAndroid() || detectIsIOS();
}

function detectIsCastRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return /CrKey/i.test(navigator.userAgent);
}

// Add a small cushion beyond the measured buffered runway so delayed timer
// delivery does not cut playback off just before the last scheduled audio ends.
const DISCONNECT_PLAYBACK_RESET_GRACE_MS = 250;

export class SendspinPlayer {
  private core: SendspinCore;
  private scheduler: AudioScheduler;
  private ownsAudioElement = false;
  private disconnectPlaybackResetTimeout: ReturnType<typeof setTimeout> | null =
    null;
  private suppressDisconnectPlaybackReset = false;

  constructor(config: SendspinPlayerConfig) {
    // Auto-detect platform
    const isAndroid = detectIsAndroid();
    const isCastRuntime = detectIsCastRuntime();
    const isMobile = detectIsMobile();

    // Determine output mode
    const outputMode =
      config.audioElement || isMobile ? "media-element" : "direct";
    this.ownsAudioElement =
      outputMode === "media-element" && !config.audioElement;

    if (this.ownsAudioElement && typeof document === "undefined") {
      throw new Error(
        "SendspinPlayer requires a DOM document to use media-element output without a provided audioElement.",
      );
    }

    let storage: SendspinStorage | null = null;
    if (config.storage !== undefined) {
      storage = config.storage;
    } else if (typeof localStorage !== "undefined") {
      storage = localStorage;
    }

    // Create core (protocol + decoding). It resolves the effective initial
    // delay, so read it back below for the scheduler's starting value.
    this.core = new SendspinCore({
      url: config.url,
      clientName: config.clientName,
      productName: config.productName,
      manufacturer: config.manufacturer,
      softwareVersion: config.softwareVersion,
      webSocket: config.webSocket,
      codecs: config.codecs,
      bufferCapacity: config.bufferCapacity,
      syncDelay: config.syncDelay,
      defaultSyncDelay: config.defaultSyncDelay,
      storage,
      requiredLeadTimeMs: config.requiredLeadTimeMs,
      minBufferMs: config.minBufferMs,
      useHardwareVolume: config.useHardwareVolume,
      onVolumeCommand: config.onVolumeCommand,
      onDelayCommand: config.onDelayCommand,
      getExternalVolume: config.getExternalVolume,
      reconnect: config.reconnect,
      onStateChange: config.onStateChange,
      onPairing: config.onPairing,
      onPairingCode: config.onPairingCode,
      onOutputHold: config.onOutputHold,
      pairingCodeOutChannels: config.pairingCodeOutChannels,
      pairingCodeFormats: config.pairingCodeFormats,
      staticPairingCode: config.staticPairingCode,
      staticPairingCodeLocations: config.staticPairingCodeLocations,
      pairingPskLocations: config.pairingPskLocations,
      suite: config.suite,
      unpairedAccess: config.unpairedAccess,
      longTermPsks: config.longTermPsks,
      applicationRoles: config.applicationRoles,
    });

    const syncDelay = this.core.getSyncDelayMs();

    // Create scheduler (Web Audio playback)
    this.scheduler = new AudioScheduler({
      stateManager: this.core._stateManager,
      timeFilter: this.core._timeFilter,
      outputMode,
      audioElement: config.audioElement,
      isAndroid,
      isCastRuntime,
      ownsAudioElement: this.ownsAudioElement,
      silentAudioSrc: isAndroid ? SILENT_AUDIO_SRC : undefined,
      syncDelayMs: syncDelay,
      useHardwareVolume: config.useHardwareVolume ?? false,
      correctionMode: config.correctionMode ?? "sync",
      storage,
      useOutputLatencyCompensation: config.useOutputLatencyCompensation ?? true,
      correctionThresholds: config.correctionThresholds,
      onOutputBufferChange: () => this.core._outputBufferChanged(),
    });

    this.core._outputBufferMsSource = () =>
      this.scheduler.measureOutputBufferMs();

    // Wire core events to scheduler
    this.core._setDecodePacing(
      () => this.scheduler.getDecodeLeadSec(),
      (serverTimeUs, serverNowUs) =>
        this.scheduler.canStillPlay(serverTimeUs, serverNowUs),
    );
    // Audio events still fire where background timers are held back.
    this.scheduler.onSourceEnded = () => this.core._wakeDecoder();
    this.core.onAudioData = (chunk) => {
      this.scheduler.handleDecodedChunk(chunk);
    };

    this.core.onStreamStart = (format, isFormatUpdate) => {
      this.scheduler.initAudioContext();
      void this.scheduler.resumeAudioContext().catch((error) => {
        console.warn("Sendspin: Failed to resume AudioContext:", error);
      });
      if (!isFormatUpdate) {
        this.scheduler.clearBuffers();
      }
      this.scheduler.startAudioElement();
    };

    this.core.onStreamClear = (fromTimestampUs) => {
      if (fromTimestampUs === undefined) {
        this.scheduler.clearBuffers();
      } else {
        this.scheduler.clearBuffersFrom(fromTimestampUs);
      }
    };

    this.core.onStreamEnd = () => {
      this.scheduler.clearBuffers();
      this.scheduler.stopAudioElement();
    };

    this.core.onVolumeUpdate = () => {
      this.scheduler.updateVolume();
    };

    this.core.onSyncDelayChange = (delayMs) => {
      this.scheduler.setSyncDelay(delayMs);
    };

    // Wire connection lifecycle for disconnect playback deferral
    this.core.onConnectionOpen = () => {
      this.cancelPendingDisconnectPlaybackReset();
    };

    this.core.onConnectionClose = () => {
      if (this.suppressDisconnectPlaybackReset) {
        return;
      }
      this.scheduleDisconnectPlaybackReset();
    };
  }

  private cancelPendingDisconnectPlaybackReset(): void {
    if (this.disconnectPlaybackResetTimeout !== null) {
      clearTimeout(this.disconnectPlaybackResetTimeout);
      this.disconnectPlaybackResetTimeout = null;
    }
  }

  private resetPlaybackStateAfterDisconnect(): void {
    this.disconnectPlaybackResetTimeout = null;
    if (this.core.isConnected) {
      return;
    }
    this.scheduler.clearBuffers();
    this.core.resetPlaybackState();
    this.scheduler.stopAudioElement();
    if (typeof navigator !== "undefined" && navigator.mediaSession) {
      navigator.mediaSession.playbackState = "paused";
    }
  }

  private scheduleDisconnectPlaybackReset(): void {
    this.cancelPendingDisconnectPlaybackReset();

    const runwaySec = Math.max(
      this.scheduler.measureBufferedPlaybackRunwaySec(),
      this.core._undecodedRunwaySec,
    );
    if (runwaySec <= 0) {
      this.resetPlaybackStateAfterDisconnect();
      return;
    }

    this.disconnectPlaybackResetTimeout = setTimeout(
      () => {
        this.resetPlaybackStateAfterDisconnect();
      },
      runwaySec * 1000 + DISCONNECT_PLAYBACK_RESET_GRACE_MS,
    );
  }

  /**
   * Initialize and resume audio playback. Call this directly from a click or
   * tap handler, before any other await, to satisfy browser autoplay policies.
   */
  async unlock(): Promise<void> {
    this.scheduler.initAudioContext();
    this.scheduler.startAudioElement();
    await this.scheduler.resumeAudioContext();
  }

  // Connect to Sendspin server
  async connect(): Promise<void> {
    this.suppressDisconnectPlaybackReset = false;
    return this.core.connect();
  }

  /**
   * Disconnect from Sendspin server. The player keeps its audio output for the
   * next connect(). Call destroy() instead when dropping the player.
   * @param reason - Optional reason for disconnecting (default: 'user_request')
   */
  disconnect(reason: GoodbyeReason = "user_request"): void {
    this.cancelPendingDisconnectPlaybackReset();
    this.suppressDisconnectPlaybackReset = true;

    this.core.disconnect(reason);

    this.scheduler.stop();

    // Reset MediaSession playbackState (if available)
    if (typeof navigator !== "undefined" && navigator.mediaSession) {
      navigator.mediaSession.playbackState = "none";
      navigator.mediaSession.metadata = null;
    }
  }

  /**
   * Disconnect and release the audio output. Call this when dropping the player.
   * @param reason - Optional reason for disconnecting (default: 'user_request')
   */
  destroy(reason?: GoodbyeReason): void {
    this.disconnect(reason);
    // An open pairing window outlives a disconnect.
    this.core.cancelPairing();
    this.scheduler.close();
  }

  /** Leave the current group. Does nothing until the server has activated the connection. */
  leaveGroup(): void {
    this.core.leaveGroup();
  }

  // Set volume (0-100). Throws RangeError if NaN. With useHardwareVolume, report a device volume change.
  setVolume(volume: number): void {
    this.core.setVolume(volume);
  }

  // Set muted state. With useHardwareVolume, report a device mute change.
  setMuted(muted: boolean): void {
    this.core.setMuted(muted);
  }

  // Set output delay (in milliseconds, 0-5000)
  setSyncDelay(delayMs: number): void {
    this.core.setSyncDelay(delayMs);
  }

  /**
   * Update the minimum startup lead time at runtime (ms). The player reports
   * this or the output latency the browser reports plus 50 ms, whichever is
   * higher.
   * Debounce calls to avoid reacting to transient fluctuations. Throws
   * RangeError if not a non-negative finite number.
   */
  setRequiredLeadTimeMs(leadTimeMs: number): void {
    this.core.setRequiredLeadTimeMs(leadTimeMs);
  }

  /**
   * Update the reported minimum ongoing buffer duration at runtime (ms).
   * Reported to the server via client/state. Debounce calls to avoid reacting
   * to transient fluctuations. Throws RangeError if not a finite number in
   * 0-5000.
   */
  setMinBufferMs(minBufferMs: number): void {
    this.core.setMinBufferMs(minBufferMs);
  }

  /**
   * Report the format the player prefers via client/state, or null to leave
   * the choice to the supportedFormats order. Throws RangeError unless the
   * format is one of supportedFormats.
   */
  setPreferredFormat(format: SupportedFormat | null): void {
    this.core.setPreferredFormat(format);
  }

  /**
   * Set the sync correction mode at runtime.
   */
  setCorrectionMode(mode: CorrectionMode): void {
    this.scheduler.setCorrectionMode(mode);
  }

  // ========================================
  // Controller Commands (sent to server)
  // ========================================

  /**
   * Send a controller command to the server. Throws unless the latest
   * controller state lists the command, and throws RangeError if a volume
   * command carries a NaN volume or a seek command a non-finite value.
   */
  sendCommand<T extends ControllerCommand>(
    command: T,
    params: ControllerCommands[T],
  ): void {
    this.core.sendCommand(command, params);
  }

  // Getters for reactive state
  get isPlaying(): boolean {
    return this.core.isPlaying;
  }

  get volume(): number {
    return this.core.volume;
  }

  get muted(): boolean {
    return this.core.muted;
  }

  get playerState(): PlayerState {
    return this.core.playerState;
  }

  get currentFormat(): StreamFormat | null {
    return this.core.currentFormat;
  }

  get preferredFormat(): SupportedFormat | null {
    return this.core.preferredFormat;
  }

  /** The formats advertised to the server, in priority order. */
  get supportedFormats(): SupportedFormat[] {
    return this.core.supportedFormats;
  }

  get isConnected(): boolean {
    return this.core.isConnected;
  }

  /** The client's stable identity id (base64url X25519 public key). */
  get clientId(): string {
    return this.core.clientId;
  }

  /**
   * The token the operator enters on the server to pair. Keep it secret,
   * since anyone with it can pair.
   */
  get pairingToken(): string {
    return this.core.pairingToken;
  }

  /** Rotate the Pairing PSK, returning the new pairing token. */
  rotatePairingPsk(): string {
    return this.core.rotatePairingPsk();
  }

  /**
   * Opens a new pairing window for 5 minutes. Static and dynamic code pairing
   * both need one. It closes on a completed pairing with a code, cancelPairing() or
   * destroy(), and stays open when the connection drops.
   * After 5 wrong static codes or 20 dynamic rounds without a correct code it
   * admits no more attempts, and pairing needs a new window.
   * Call it only when the user presses a pairing button on the device, never
   * because the server asked or onPairing("pending") fired.
   */
  openPairingWindow(): void {
    this.core.openPairingWindow();
  }

  /** Close the pairing window and cancel an in-progress attempt with pair/abort user_cancelled. */
  cancelPairing(): void {
    this.core.cancelPairing();
  }

  // Get current correction mode
  get correctionMode(): CorrectionMode {
    return this.scheduler.correctionMode;
  }

  // Time sync info for debugging
  get timeSyncInfo(): { synced: boolean; offset: number; error: number } {
    return this.core.timeSyncInfo;
  }

  /** Get current server time in microseconds using synchronized clock */
  getCurrentServerTimeUs(): number {
    return this.core.getCurrentServerTimeUs();
  }

  /** Get current track progress with real-time position calculation */
  get trackProgress(): {
    positionMs: number;
    durationMs: number;
    playbackSpeed: number;
  } | null {
    return this.core.trackProgress;
  }

  // Sync info for debugging/display
  get syncInfo(): {
    clockDriftPercent: number;
    syncErrorMs: number;
    resyncCount: number;
    outputLatencyMs: number;
    playbackRate: number;
    correctionMethod: "none" | "samples" | "rate" | "resync";
    samplesAdjusted: number;
    correctionMode: CorrectionMode;
    /** AudioContext.baseLatency, null when there is no context or the browser lacks it. */
    browserBaseLatencyMs: number | null;
    /** AudioContext.outputLatency, null when there is no context or the browser lacks it. */
    browserOutputLatencyMs: number | null;
    /** The required_lead_time_ms last sent to the server, null before the first one. */
    reportedLeadTimeMs: number | null;
  } {
    return {
      ...this.scheduler.syncInfo,
      reportedLeadTimeMs: this.core._reportedLeadTimeMs,
    };
  }
}

// Re-export types for convenience
export * from "./types.js";
export { SendspinTimeFilter } from "./core/time-filter.js";
export { SendspinCore } from "./core/core.js";
export { loadSendspinClientIdentity } from "./client-identity.js";
export type { SendspinClientIdentity } from "./client-identity.js";
export { SendspinDecoder } from "./audio/decoder.js";
export { AudioScheduler } from "./audio/scheduler.js";

// Export platform detection utilities
export { detectIsAndroid, detectIsIOS, detectIsMobile, detectIsCastRuntime };
