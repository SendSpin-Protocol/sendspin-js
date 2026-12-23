/**
 * SendspinCore: Protocol + decoding layer.
 *
 * Manages the WebSocket connection, Sendspin protocol, time synchronization,
 * state management, and audio decoding. Emits decoded PCM audio chunks that
 * can be consumed by SendspinPlayer for playback, or by visualization/analysis
 * tools directly.
 */

import { SendspinDecoder } from "../audio/decoder.js";
import { DecodeQueue } from "../audio/decode-queue.js";
import { ProtocolHandler } from "./protocol-handler.js";
import { StateManager } from "./state-manager.js";
import { WebSocketManager } from "./websocket-manager.js";
import { SendspinTimeFilter } from "./time-filter.js";
import { StaticDelayStore } from "./static-delay-store.js";
import { VolumeStore } from "./volume-store.js";
import { clampSyncDelayMs } from "../sync-delay.js";
import { Identity } from "./noise/identity.js";
import { PskStore } from "./noise/psk.js";
import { SendspinTransport } from "./transport.js";
import type { HandshakeInfo } from "./transport.js";
import { SUITES } from "./noise/suites.js";
import { PairingManager } from "./pairing.js";
import { base64urlDecode } from "./noise/base64url.js";
import { encodePairingToken } from "./noise/pairing-token.js";
import { findLimitViolation } from "./server-limits.js";
import type {
  ActivatePairing,
  SendspinCoreConfig,
  DecodedAudioChunk,
  StreamFormat,
  SupportedFormat,
  GoodbyeReason,
  PlayerState,
  ControllerCommand,
  ControllerCommands,
  ServerStatePayload,
  GroupUpdatePayload,
} from "../types.js";
import type { StreamHandler } from "../internal-types.js";

export class SendspinCore implements StreamHandler {
  private wsManager: WebSocketManager;
  private protocolHandler: ProtocolHandler;
  private stateManager: StateManager;
  private timeFilter: SendspinTimeFilter;
  private decoder: SendspinDecoder;
  /** Null until _setDecodePacing(), so audio is then decoded on arrival. */
  private decodeQueue: DecodeQueue | null = null;

  private config: SendspinCoreConfig;
  private _syncDelayMs: number;
  private delayStore: StaticDelayStore;

  private identity: Identity;
  private pskStore: PskStore;
  private transport: SendspinTransport;
  private pairing: PairingManager;
  private handshakeInfo: HandshakeInfo | null = null;

  // Stream events — consumers (e.g., SendspinPlayer) subscribe to these
  private _onAudioData?: (chunk: DecodedAudioChunk) => void;
  private _onStreamStart?: (
    format: StreamFormat,
    isFormatUpdate: boolean,
  ) => void;
  private _onStreamClear?: (fromTimestampUs?: number) => void;
  private _onStreamEnd?: () => void;
  private _onVolumeUpdate?: () => void;
  private _onSyncDelayChange?: (delayMs: number) => void;
  private _onConnectionOpen?: () => void;
  private _onConnectionClose?: () => void;
  private _measureOutputBufferMs?: () => number;

  constructor(config: SendspinCoreConfig) {
    if (!config.storage) {
      console.warn(
        "Sendspin: no storage provided, so the identity, Pairing PSK and paired servers are kept in memory only and reset on reload.",
      );
    }
    this.identity = Identity.loadOrCreate(config.storage ?? null);
    const clientName =
      config.clientName ??
      `Sendspin JS Client (${this.identity.clientId.slice(0, 6)})`;

    this.config = { ...config, clientName };

    // Initial delay precedence: explicit config, then persisted, then default.
    this.delayStore = new StaticDelayStore(config.storage ?? null);
    const persisted = this.delayStore.load();
    const initialDelay =
      config.syncDelay ?? persisted ?? config.defaultSyncDelay ?? 0;
    this._syncDelayMs = clampSyncDelayMs(initialDelay);

    this.timeFilter = new SendspinTimeFilter();
    this.stateManager = new StateManager(
      config.onStateChange,
      new VolumeStore(config.storage ?? null),
    );

    this.decoder = new SendspinDecoder(
      (chunk) => {
        if (
          this.stateManager.isChunkLive(chunk.generation, chunk.serverTimeUs)
        ) {
          this._onAudioData?.(chunk);
        }
      },
      () => this.stateManager.firstLiveGeneration,
    );

    this.wsManager = new WebSocketManager(config.reconnect);

    this.pskStore = new PskStore(config.storage ?? null);
    for (const r of config.longTermPsks ?? []) {
      if (!r.serverId) throw new Error("longTermPsks entries need a serverId");
      this.pskStore.addLongTerm(base64urlDecode(r.psk), r.serverId);
    }
    // Standing candidate: a server may re-handshake to it before the app reads pairingToken.
    this.pskStore.getOrCreatePairingPsk();

    this.transport = new SendspinTransport(
      this.wsManager,
      {
        identity: this.identity,
        pskStore: this.pskStore,
        suiteId: config.suite ?? "chacha",
        unpairedAccess: config.unpairedAccess ?? true,
        pairMethods: () => this.pairing.supportedPairMethods(),
        supportedRoles: () => this.protocolHandler.supportedRoles,
      },
      {
        onHandshakeComplete: (info) => {
          const isRehandshake = this.handshakeInfo !== null;
          this.handshakeInfo = info;
          // Drop any pending pairing PSK a re-handshake would otherwise strand.
          this.pairing.reset();
          this.protocolHandler.resetActivation(isRehandshake);
        },
        onControlMessage: (msg, receivedAtUs) =>
          this.routeControl(msg, receivedAtUs),
        onBinaryMessage: (bytes, receivedAtUs) => {
          // Audio chunks are checked even while no player role is active.
          if (bytes[0] === 4 && bytes.byteLength < 13) {
            console.warn(
              "Sendspin: closing the connection due to an invalid audio message shorter than 13 bytes",
            );
            this.transport.close();
            return;
          }
          this.protocolHandler.handleBinaryMessage(bytes, receivedAtUs);
        },
        onActivateRefused: (activeRoles) => {
          this.protocolHandler.resumeActivation(activeRoles);
          this.pairing.onRefusedActivate();
        },
      },
    );

    this.pairing = new PairingManager({
      sendControl: (m) => this.transport.sendControl(m),
      close: () => this.transport.close(),
      pskStore: this.pskStore,
      serverId: () => this.handshakeInfo?.serverId ?? "",
      handshakeHash: () => this.transport.handshakeHash,
      aeadSeal: (key, plaintext) =>
        SUITES[config.suite ?? "chacha"].aeadEncrypt(
          key,
          0,
          new Uint8Array(0),
          plaintext,
        ),
      onPairingCode: config.onPairingCode ?? null,
      pairingCodeOutChannels: config.pairingCodeOutChannels,
      pairingCodeFormats: config.pairingCodeFormats,
      staticPairingCode: config.staticPairingCode,
      staticPairingCodeLocations: config.staticPairingCodeLocations,
      pairingPskLocations: config.pairingPskLocations,
      onEvent: (e, d) => {
        // The new pairing record withdraws 'set_output_delay' until the session is paired.
        if (e === "finalized") this.protocolHandler.sendStateUpdate();
        this.config.onPairing?.(e, d);
      },
      onOutputHold: (held) => {
        this.stateManager.outputHeld = held;
        this._onVolumeUpdate?.();
        this.config.onOutputHold?.(held);
      },
    });

    const helloContext = {
      pairMethods: () => this.pairing.supportedPairMethods(),
      unpairedAccess: config.unpairedAccess ?? true,
    };

    this.protocolHandler = new ProtocolHandler(
      this.transport,
      helloContext,
      this, // this class implements StreamHandler
      this.stateManager,
      this.timeFilter,
      {
        clientName,
        productName: config.productName,
        manufacturer: config.manufacturer,
        softwareVersion: config.softwareVersion,
        codecs: config.codecs,
        bufferCapacity: config.bufferCapacity,
        requiredLeadTimeMs: config.requiredLeadTimeMs,
        minBufferMs: config.minBufferMs,
        useHardwareVolume: config.useHardwareVolume,
        onVolumeCommand: config.onVolumeCommand,
        onDelayCommand: config.onDelayCommand,
        getExternalVolume: config.getExternalVolume,
        // Once the client holds a pairing record, 'set_output_delay' needs a paired session.
        offerOutputDelayCommand: () =>
          this.transport.handshakeInfo?.category === "long_term" ||
          !this.pskStore.hasLongTerm(),
        applicationRoles: config.applicationRoles,
      },
    );
  }

  // Route decrypted control messages from the transport. Pairing handles its
  // own pair messages and also sees every server/hello and server/activate.
  private routeControl(
    msg: { type: string; payload?: unknown },
    receivedAtUs: number,
  ): void {
    const violation = findLimitViolation(msg, this.protocolHandler);
    if (violation) return this.transport.closeOnProtocolError(violation);
    if (msg.type === "server/hello") {
      this.pairing.onServerHello(
        ((msg.payload ?? {}) as { languages?: unknown }).languages,
      );
    }
    if (msg.type === "server/activate") {
      const p = (msg.payload ?? {}) as {
        activities?: string[];
        pairing?: ActivatePairing;
      };
      this.protocolHandler.handleServerMessage(msg as never, receivedAtUs);
      this.pairing.onActivate(p.activities ?? [], p.pairing);
      return;
    }
    if (msg.type === "server/pair-init") {
      return this.pairing.onPairInit(
        (msg.payload ?? {}) as { nonce_A?: string },
      );
    }
    if (msg.type === "server/pair-auth") {
      return this.pairing.onPairAuth(
        (msg.payload ?? {}) as { pake_msg_1?: string },
      );
    }
    if (msg.type === "server/pair-confirm") {
      return this.pairing.onPairConfirm(
        (msg.payload ?? {}) as { server_kc?: string },
      );
    }
    if (msg.type === "server/pair-finalize")
      return this.pairing.onPairFinalize();
    if (msg.type === "pair/abort") {
      return this.pairing.onAbort(
        ((msg.payload ?? {}) as { reason?: unknown }).reason ?? "",
      );
    }
    this.protocolHandler.handleServerMessage(msg as never, receivedAtUs);
  }

  private onTransportClose(): void {
    this.resetSession();
    console.log("Sendspin: Connection closed");
    this._onConnectionClose?.();
  }

  private resetSession(): void {
    // Drop the transport's handshake timer and stale session so a reconnect
    // starts clean and a synchronous send from onConnectionOpen can't emit a
    // frame under the dead session's keys.
    this.transport.onSocketClosed();
    this.handshakeInfo = null;
    this.protocolHandler.stopTimeSync();
    this.protocolHandler.resetActivation();
    this.pairing.reset();
    this.stateManager.clearConnectionState();
    // Stop periodic state-update sends so they don't spam
    // "WebSocket not connected" warnings after the transport is gone.
    this.stateManager.clearStateUpdateInterval();
  }

  // ========================================
  // StreamHandler implementation
  // (called by ProtocolHandler)
  // ========================================

  handleBinaryMessage(data: ArrayBuffer): void {
    const format = this.stateManager.currentStreamFormat;
    if (!format) {
      console.warn("Sendspin: Received audio chunk but no stream format set");
      return;
    }
    const generation = this.stateManager.streamGeneration;
    if (this.decodeQueue) {
      this.decodeQueue.push(data, format, generation);
    } else {
      void this.decoder.handleBinaryMessage(data, format, generation);
    }
  }

  handleStreamStart(format: StreamFormat, isFormatUpdate: boolean): void {
    if (!isFormatUpdate) {
      this.discardPendingAudio();
    }
    this._onStreamStart?.(format, isFormatUpdate);
  }

  handleStreamClear(fromTimestampUs?: number): void {
    if (fromTimestampUs === undefined) {
      this.discardPendingAudio();
    } else {
      this.stateManager.clearStreamFrom(fromTimestampUs);
    }
    this._onStreamClear?.(fromTimestampUs);
  }

  handleStreamEnd(): void {
    this.discardPendingAudio();
    this._onStreamEnd?.();
  }

  // A new generation makes the decoder drop decodes still in flight.
  private discardPendingAudio(): void {
    this.stateManager.resetStreamAnchors();
    this.decodeQueue?.clear();
    this.decoder.clearState();
  }

  handleTimeSynchronized(): void {
    void this.decodeQueue?.pump();
  }

  handleVolumeUpdate(): void {
    this._onVolumeUpdate?.();
  }

  private applyDelay(delayMs: number): void {
    this._syncDelayMs = clampSyncDelayMs(delayMs);
    this.delayStore.save(this._syncDelayMs);
    this._onSyncDelayChange?.(this._syncDelayMs);
    void this.decodeQueue?.pump();
  }

  handleSyncDelayChange(delayMs: number): void {
    this.applyDelay(delayMs);
  }

  getSyncDelayMs(): number {
    return this._syncDelayMs;
  }

  /** @internal */
  measureOutputBufferMs(): number {
    return this._measureOutputBufferMs?.() ?? 0;
  }

  // ========================================
  // Event registration
  // ========================================

  set onAudioData(cb: ((chunk: DecodedAudioChunk) => void) | undefined) {
    this._onAudioData = cb;
  }
  set onStreamStart(
    cb: ((format: StreamFormat, isFormatUpdate: boolean) => void) | undefined,
  ) {
    this._onStreamStart = cb;
  }
  set onStreamClear(cb: ((fromTimestampUs?: number) => void) | undefined) {
    this._onStreamClear = cb;
  }
  set onStreamEnd(cb: (() => void) | undefined) {
    this._onStreamEnd = cb;
  }
  set onVolumeUpdate(cb: (() => void) | undefined) {
    this._onVolumeUpdate = cb;
  }
  set onSyncDelayChange(cb: ((delayMs: number) => void) | undefined) {
    this._onSyncDelayChange = cb;
  }
  set onConnectionOpen(cb: (() => void) | undefined) {
    this._onConnectionOpen = cb;
  }
  set onConnectionClose(cb: (() => void) | undefined) {
    this._onConnectionClose = cb;
  }

  // ========================================
  // Connection
  // ========================================

  async connect(): Promise<void> {
    // Replacing a live socket detaches its close handler, so reset its session here.
    if (this.isConnected) this.resetSession();
    const onOpen = () => {
      // Reset on open, not close, since buffered audio keeps using the old filter after a drop.
      this.timeFilter.reset();
      this._onConnectionOpen?.();
      this.transport.start();
    };
    const onMessage = (event: MessageEvent) => {
      this.transport.handleRaw(event);
    };
    const onError = (error: Event) => {
      console.error("Sendspin: WebSocket error", error);
    };
    const onClose = () => this.onTransportClose();

    if (this.config.webSocket) {
      // Adopt externally-managed WebSocket
      await this.wsManager.adopt(
        this.config.webSocket,
        onOpen,
        onMessage,
        onError,
        onClose,
      );
    } else {
      if (!this.config.url) {
        throw new Error(
          "SendspinCore requires either url or webSocket to be provided.",
        );
      }
      if (!/^wss?:\/\//i.test(this.config.url)) {
        throw new Error(
          `The url option must use ws:// or wss://, got ${JSON.stringify(this.config.url)}.`,
        );
      }

      await this.wsManager.connect(
        this.config.url,
        onOpen,
        onMessage,
        onError,
        onClose,
      );
    }
  }

  /**
   * Reset playback-related state (isPlaying, currentStreamFormat) without
   * tearing down the connection. Intended for transport-loss cleanup after
   * any buffered audio has finished draining.
   */
  resetPlaybackState(): void {
    this.stateManager.isPlaying = false;
    this.stateManager.currentStreamFormat = null;
  }

  disconnect(reason: GoodbyeReason = "user_request"): void {
    if (this.transport.ready) {
      this.protocolHandler.sendGoodbye(reason);
    }
    this.protocolHandler.stopTimeSync();
    this.stateManager.clearAllIntervals();
    this.wsManager.disconnect();
    this.resetSession();
    this.decodeQueue?.clear();
    this.decoder.close();
    this.timeFilter.reset();
    this.stateManager.reset();
  }

  /** Leave the current group. Does nothing until the server has activated the connection. */
  leaveGroup(): void {
    this.protocolHandler.sendLeave();
  }

  // ========================================
  // Volume / Mute
  // ========================================

  setVolume(volume: number): void {
    if (Number.isNaN(volume)) throw new RangeError("volume must be a number");
    this.stateManager.volume = volume;
    this._onVolumeUpdate?.();
    this.protocolHandler.sendStateUpdate();
  }

  setMuted(muted: boolean): void {
    this.stateManager.muted = muted;
    this._onVolumeUpdate?.();
    this.protocolHandler.sendStateUpdate();
  }

  // ========================================
  // Sync delay
  // ========================================

  setSyncDelay(delayMs: number): void {
    this.applyDelay(delayMs);
    this.protocolHandler.sendStateUpdate();
  }

  // ========================================
  // Buffer timing
  // ========================================

  setRequiredLeadTimeMs(leadTimeMs: number): void {
    this.protocolHandler.setRequiredLeadTimeMs(leadTimeMs);
  }

  setMinBufferMs(minBufferMs: number): void {
    this.protocolHandler.setMinBufferMs(minBufferMs);
  }

  setPreferredFormat(format: SupportedFormat | null): void {
    this.protocolHandler.setPreferredFormat(format);
  }

  get preferredFormat(): SupportedFormat | null {
    return this.protocolHandler.preferredFormat;
  }

  get supportedFormats(): SupportedFormat[] {
    return this.protocolHandler.supportedFormats;
  }

  // ========================================
  // Controller commands
  // ========================================

  sendCommand<T extends ControllerCommand>(
    command: T,
    params: ControllerCommands[T],
  ): void {
    const supportedCommands =
      this.stateManager.serverState.controller?.supported_commands;
    if (!supportedCommands) {
      throw new Error(
        `Command '${command}' cannot be sent before the server reports its controller state`,
      );
    }
    if (!supportedCommands.includes(command)) {
      throw new Error(
        `Command '${command}' is not supported by the server. ` +
          `Supported commands: ${supportedCommands.join(", ")}`,
      );
    }
    if (
      command === "volume" &&
      Number.isNaN((params as ControllerCommands["volume"]).volume)
    ) {
      throw new RangeError("volume must be a number");
    }
    if (
      command === "seek" &&
      !Number.isFinite((params as ControllerCommands["seek"]).position_ms)
    ) {
      throw new RangeError("position_ms must be a finite number");
    }
    if (
      command === "seek_relative" &&
      !Number.isFinite(
        (params as ControllerCommands["seek_relative"]).offset_ms,
      )
    ) {
      throw new RangeError("offset_ms must be a finite number");
    }
    this.protocolHandler.sendCommand(command, params);
  }

  // ========================================
  // State getters
  // ========================================

  get isPlaying(): boolean {
    return this.stateManager.isPlaying;
  }

  get volume(): number {
    return this.stateManager.volume;
  }

  get muted(): boolean {
    return this.stateManager.muted;
  }

  get playerState(): PlayerState {
    return this.stateManager.playerState;
  }

  get currentFormat(): StreamFormat | null {
    return this.stateManager.currentStreamFormat;
  }

  get isConnected(): boolean {
    return this.wsManager.isConnected();
  }

  // ========================================
  // Identity / pairing
  // ========================================

  get clientId(): string {
    return this.identity.clientId;
  }

  get pairingToken(): string {
    return encodePairingToken(
      this.clientId,
      this.pskStore.getOrCreatePairingPsk(),
    );
  }

  rotatePairingPsk(): string {
    this.pskStore.rotatePairingPsk();
    return this.pairingToken;
  }

  /**
   * Operator gesture that opens a new pairing window for about 5 minutes. Both
   * pairing code methods need one. It outlives a disconnect, so call
   * cancelPairing() before dropping the core.
   */
  openPairingWindow(): void {
    this.pairing.openPairingWindow();
  }

  /** Close the pairing window and cancel an in-progress attempt with pair/abort user_cancelled. */
  cancelPairing(): void {
    this.pairing.cancelPairing();
  }

  get timeSyncInfo(): { synced: boolean; offset: number; error: number } {
    return {
      synced: this.timeFilter.is_synchronized,
      offset: Math.round(this.timeFilter.offset / 1000),
      error: Math.round(this.timeFilter.error / 1000),
    };
  }

  getCurrentServerTimeUs(): number {
    return this.timeFilter.computeServerTime(
      Math.floor(performance.now() * 1000),
    );
  }

  get trackProgress(): {
    positionMs: number;
    durationMs: number;
    playbackSpeed: number;
  } | null {
    const metadata = this.stateManager.serverState.metadata;
    if (!metadata?.progress) {
      return null;
    }

    const serverTimeUs = this.getCurrentServerTimeUs();
    const elapsedUs = serverTimeUs - metadata.timestamp;
    const positionMs =
      metadata.progress.track_progress +
      (elapsedUs * metadata.progress.playback_speed) / 1_000_000;

    const trackDuration = metadata.progress.track_duration;
    return {
      // track_duration 0 means unbounded (live radio), so floor at 0 only.
      positionMs:
        trackDuration === 0
          ? Math.max(0, positionMs)
          : Math.max(0, Math.min(positionMs, trackDuration)),
      durationMs: trackDuration,
      playbackSpeed: metadata.progress.playback_speed / 1000,
    };
  }

  // ========================================
  // Internal accessors (for SendspinPlayer)
  // ========================================

  /** @internal */
  get _stateManager(): StateManager {
    return this.stateManager;
  }

  /** @internal */
  get _timeFilter(): SendspinTimeFilter {
    return this.timeFilter;
  }

  /**
   * @internal Keeps received audio encoded until this many seconds before its
   * server timestamp, instead of decoding it on arrival. Chunks that can no
   * longer play are skipped.
   */
  _setDecodePacing(
    getLeadSec: () => number,
    canStillPlay: (serverTimeUs: number, serverNowUs: number) => boolean,
  ): void {
    this.decodeQueue = new DecodeQueue(
      (data, format, generation) =>
        this.decoder.handleBinaryMessage(data, format, generation),
      () =>
        this.timeFilter.is_synchronized ? this.getCurrentServerTimeUs() : null,
      (generation, serverTimeUs) =>
        this.stateManager.isChunkLive(generation, serverTimeUs),
      getLeadSec,
      canStillPlay,
    );
  }

  /** @internal Decodes queued audio that is due, without waiting for a timer. */
  _wakeDecoder(): void {
    void this.decodeQueue?.pump();
  }

  /** @internal Seconds of received audio not yet decoded. */
  get _undecodedRunwaySec(): number {
    return this.decodeQueue?.runwaySec() ?? 0;
  }

  /** @internal */
  set _outputBufferMsSource(source: (() => number) | undefined) {
    this._measureOutputBufferMs = source;
  }

  /** @internal */
  _outputBufferChanged(): void {
    this.protocolHandler.outputBufferChanged();
  }

  /** @internal */
  get _reportedLeadTimeMs(): number | null {
    return this.protocolHandler.reportedLeadTimeMs;
  }
}
