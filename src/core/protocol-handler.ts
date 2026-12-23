import type { SendspinTimeFilter } from "./time-filter.js";
import type {
  ApplicationRole,
  ApplicationRoleSession,
  ClientGoodbye,
  ClientHello,
  ClientLeave,
  ClientState,
  Codec,
  ControllerCommand,
  ControllerCommands,
  GoodbyeReason,
  GroupUpdate,
  MessageType,
  ServerCommand,
  ServerActivate,
  ServerMessage,
  ServerStateController,
  ServerStateMetadata,
  ServerTime,
  StreamFormat,
  SupportedFormat,
  SupportedPairMethods,
} from "../types.js";
import type { StreamHandler } from "../internal-types.js";
import { clampVolume, type StateManager } from "./state-manager.js";
import { TimeSyncManager } from "./time-sync-manager.js";
import {
  findSupportedFormat,
  getDefaultBufferCapacity,
  getSupportedFormats,
} from "./codec-support.js";
import { clampSyncDelayMs } from "../sync-delay.js";
import { ApplicationRoles } from "./application-roles.js";

// Constants
const STATE_UPDATE_INTERVAL = 5000; // 5 seconds

const DEFAULT_REQUIRED_LEAD_TIME_MS = 250;
const DEFAULT_MIN_BUFFER_MS = 250;
// Network and decoding time on top of the output buffer.
const OUTPUT_BUFFER_MARGIN_MS = 50;
const MAX_MIN_BUFFER_MS = 5000;
const MAX_TEXT_BYTES = 64;
const MAX_HELLO_BYTES = 16384;
const MAX_HELLO_DEPTH = 10;

const AUDIO_CHUNK_TYPE = 4;

type ClientStatePlayer = NonNullable<ClientState["payload"]["player"]>;
type PlayerCommand = ServerCommand["payload"]["player"];

function toBufferMs(value: number, name: string, max = Infinity): number {
  if (!isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  if (value > max) {
    throw new RangeError(`${name} must be at most ${max}, got ${value}`);
  }
  return Math.round(value);
}

const utf8 = new TextEncoder();

function truncateUtf8(text: string): string;
function truncateUtf8(text: string | undefined): string | undefined;
function truncateUtf8(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const bytes = utf8.encode(text);
  if (bytes.length <= MAX_TEXT_BYTES) return text;
  let end = MAX_TEXT_BYTES;
  // Step back over UTF-8 continuation bytes to the start of the cut character.
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
    bytes.subarray(0, end),
  );
}

// The root is level 1 and each nested object or array adds one.
function nestsDeeperThan(value: unknown, levels: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (levels === 0) return true;
  return Object.values(value).some((child) =>
    nestsDeeperThan(child, levels - 1),
  );
}

// Returns a copy, so later changes to a support object cannot reach the wire.
function checkedHello(hello: ClientHello): ClientHello {
  const json = JSON.stringify(hello);
  const bytes = utf8.encode(json).length;
  if (bytes > MAX_HELLO_BYTES) {
    throw new RangeError(
      `client/hello is ${bytes} bytes of UTF-8 JSON, over the ${MAX_HELLO_BYTES} bytes the spec allows. Shrink the application role support objects.`,
    );
  }
  const copy = JSON.parse(json) as ClientHello;
  if (nestsDeeperThan(copy, MAX_HELLO_DEPTH)) {
    throw new RangeError(
      `client/hello nests deeper than the ${MAX_HELLO_DEPTH} levels the spec allows. Flatten the application role support objects.`,
    );
  }
  return copy;
}

export interface MessageSender {
  sendControl(msg: object, role?: string): void;
  sendBinary(type: number, data: Uint8Array, role: string): void;
}

export interface HelloContext {
  pairMethods(): SupportedPairMethods;
  unpairedAccess: boolean;
}

export interface ProtocolHandlerConfig {
  clientName?: string;
  productName?: string;
  manufacturer?: string;
  softwareVersion?: string;
  codecs?: Codec[];
  bufferCapacity?: number;
  requiredLeadTimeMs?: number;
  minBufferMs?: number;
  useHardwareVolume?: boolean;
  onVolumeCommand?: (volume: number, muted: boolean) => void;
  onDelayCommand?: (delayMs: number) => void;
  getExternalVolume?: () => { volume: number; muted: boolean };
  /** Whether the player may list 'set_output_delay' on the current session. */
  offerOutputDelayCommand?: () => boolean;
  applicationRoles?: ApplicationRole[];
}

export class ProtocolHandler {
  private clientName: string;
  private productName?: string;
  private manufacturer?: string;
  private softwareVersion?: string;
  private codecs: Codec[];
  private advertisedFormats: SupportedFormat[] | null = null;
  private formatPreference: SupportedFormat | null = null;
  private bufferCapacity: number | undefined;
  private requiredLeadTimeMs: number;
  private minBufferMs: number;
  private useHardwareVolume: boolean;
  private onVolumeCommand?: (volume: number, muted: boolean) => void;
  private onDelayCommand?: (delayMs: number) => void;
  private getExternalVolume?: () => { volume: number; muted: boolean };
  private offerOutputDelayCommand: () => boolean;
  private roles: ApplicationRoles;
  private controllerSession: ApplicationRoleSession | null = null;
  private timeSyncManager: TimeSyncManager;
  private activated = false;
  private newConnection = true;
  private awaitingFirstMetadata = false;
  private skipHardwareRead = false;
  private lastSentState: string | null = null;
  private lastSentPlayer: ClientStatePlayer | null = null;
  private keepLastVolume = false;
  private readonly hello: ClientHello;

  constructor(
    private sender: MessageSender,
    private helloContext: HelloContext,
    private streamHandler: StreamHandler,
    private stateManager: StateManager,
    private timeFilter: SendspinTimeFilter,
    config: ProtocolHandlerConfig = {},
  ) {
    this.clientName = truncateUtf8(config.clientName ?? "Sendspin Player");
    this.productName = truncateUtf8(config.productName);
    this.manufacturer = truncateUtf8(config.manufacturer);
    this.softwareVersion = truncateUtf8(config.softwareVersion);
    this.codecs = config.codecs ?? ["opus", "flac", "pcm"];
    // Left undefined so the capacity is derived from the formats actually
    // advertised in client/hello (see sendClientHello).
    this.bufferCapacity =
      config.bufferCapacity === undefined
        ? undefined
        : Math.round(config.bufferCapacity);
    this.requiredLeadTimeMs = toBufferMs(
      config.requiredLeadTimeMs ?? DEFAULT_REQUIRED_LEAD_TIME_MS,
      "requiredLeadTimeMs",
    );
    this.minBufferMs = toBufferMs(
      config.minBufferMs ?? DEFAULT_MIN_BUFFER_MS,
      "minBufferMs",
      MAX_MIN_BUFFER_MS,
    );
    this.useHardwareVolume = config.useHardwareVolume ?? false;
    this.onVolumeCommand = config.onVolumeCommand;
    this.onDelayCommand = config.onDelayCommand;
    this.getExternalVolume = config.getExternalVolume;
    this.offerOutputDelayCommand =
      config.offerOutputDelayCommand ?? (() => true);
    this.roles = new ApplicationRoles(
      this.builtInRoles(),
      config.applicationRoles ?? [],
      {
        sendControl: (msg, role) => sender.sendControl(msg, role),
        sendBinary: (type, data, role) => sender.sendBinary(type, data, role),
        sendState: () => this.sendStateUpdate(),
        computeClientTime: (us) => timeFilter.computeClientTime(us),
        computeServerTime: (us) => timeFilter.computeServerTime(us),
      },
    );
    this.timeSyncManager = new TimeSyncManager(
      sender,
      stateManager,
      timeFilter,
      () => {
        this.stateManager.applyHeldMetadata((timestampUs) =>
          this.metadataDelayMs(timestampUs),
        );
        this.sendStateUpdate();
        this.streamHandler.handleTimeSynchronized();
      },
    );
    this.hello = checkedHello(this.clientHello());
  }

  private builtInRoles(): ApplicationRole[] {
    const playerSupport = () => this.playerSupport();
    return [
      {
        id: "player@v1",
        get support() {
          return playerSupport();
        },
        binaryMessageIds: [AUDIO_CHUNK_TYPE],
        getState: () => this.playerState(),
        onStreamStart: (format) =>
          this.handleStreamStart(format as StreamFormat),
        onStreamClear: (_serverTransmittedUs, fromTimestampUs) =>
          this.handleStreamClear(fromTimestampUs),
        onStreamEnd: () => {
          console.log("Sendspin: Stream ended");
          this.endPlayerStream();
        },
        onServerCommand: (command) =>
          this.handleServerCommand(command as PlayerCommand),
        onBinaryMessage: (id, data) => {
          // The decoder parses the whole message, type byte included.
          const message = new Uint8Array(data.byteLength + 1);
          message[0] = id;
          message.set(data, 1);
          this.streamHandler.handleBinaryMessage(message.buffer);
        },
        onDeactivate: () => {
          if (this.stateManager.currentStreamFormat !== null) {
            this.endPlayerStream();
          }
        },
      },
      {
        id: "controller@v1",
        onActivate: (session) => (this.controllerSession = session),
        onServerState: (controller) =>
          this.stateManager.updateServerState({
            controller: controller as ServerStateController,
          }),
        onDeactivate: () => this.stateManager.discardRoleState(["controller"]),
      },
      {
        id: "metadata@v1",
        onActivate: () => (this.awaitingFirstMetadata = true),
        onServerState: (metadata) =>
          this.applyMetadata(metadata as ServerStateMetadata),
        onDeactivate: () => this.stateManager.discardRoleState(["metadata"]),
      },
    ];
  }

  // Handle server messages
  handleServerMessage(message: ServerMessage, receivedAtUs: number): void {
    switch (message.type) {
      case "server/hello":
        this.handleServerHello();
        break;

      case "server/activate":
        this.handleServerActivate(message as ServerActivate);
        break;

      case "server/time":
        this.timeSyncManager.handleServerTime(
          message as ServerTime,
          receivedAtUs,
        );
        break;

      case "group/update":
        this.stateManager.updateGroupState((message as GroupUpdate).payload);
        break;
    }
    this.roles.handleMessage(message);
  }

  handleBinaryMessage(bytes: Uint8Array, receivedAtUs: number): void {
    this.roles.handleBinary(bytes, receivedAtUs);
  }

  isRoleActive(id: string): boolean {
    return this.roles.isVersionActive(id);
  }

  /** Whether 'playback' is in the current activities. */
  get playback(): boolean {
    return this.roles.playback;
  }

  /** The roles offered in client/hello. */
  get supportedRoles(): string[] {
    return this.hello.payload.supported_roles;
  }

  /** The player's current supported_commands. */
  get playerCommands(): ClientStatePlayer["supported_commands"] {
    return this.offerOutputDelayCommand()
      ? ["volume", "mute", "set_output_delay"]
      : ["volume", "mute"];
  }

  // Handle server hello: reply with client/hello. client/state and time-sync
  // are deferred to server/activate.
  private handleServerHello(): void {
    console.log("Sendspin: Connected to server");
    this.sendClientHello();
  }

  // Handle server/activate: start the initial client/state (held until the
  // clock syncs), time-sync, and periodic state updates. A repeat activate only
  // applies role changes.
  private handleServerActivate(message: ServerActivate): void {
    this.applyActivation(
      message.payload.active_roles,
      message.payload.activities.includes("playback"),
    );
  }

  /** Resume after a server/activate the client refused, under the roles still in effect. */
  resumeActivation(activeRoles: string[]): void {
    this.applyActivation(activeRoles);
  }

  private applyActivation(
    activeRoles: string[] | undefined,
    playback?: boolean,
  ): void {
    if (this.newConnection) {
      this.newConnection = false;
      // A new connection starts without streams.
      if (this.stateManager.currentStreamFormat !== null)
        this.endPlayerStream();
    }
    let rolesChanged = false;
    if (activeRoles !== undefined) {
      const { changed, addedState } = this.roles.applyActivation(
        new Set(activeRoles),
        playback,
      );
      // A version swap can leave client/state unchanged, but the server still needs one.
      if (addedState) this.lastSentState = null;
      // A role callback disconnected.
      if (this.newConnection) return;
      rolesChanged = changed;
    }
    if (this.activated) {
      if (rolesChanged) this.sendStateUpdate();
      return;
    }
    this.activated = true;
    this.lastSentState = null;
    this.sendStateUpdate();
    this.timeSyncManager.startAndSchedule();

    const stateInterval = globalThis.setInterval(
      () => this.sendStateUpdate(),
      STATE_UPDATE_INTERVAL,
    );
    this.stateManager.setStateUpdateInterval(stateInterval);
  }

  // Restart the periodic state update interval.
  // Called after volume commands to prevent a pending periodic update
  // from sending stale hardware volume shortly after the command response.
  private restartStateUpdateInterval(): void {
    const newInterval = globalThis.setInterval(
      () => this.sendStateUpdate(),
      STATE_UPDATE_INTERVAL,
    );
    this.stateManager.setStateUpdateInterval(newInterval);
  }

  stopTimeSync(): void {
    this.timeSyncManager.stop();
  }

  /**
   * Clear the activate guard so the next server/activate (e.g. after a reconnect on a
   * reused handler) restarts time-sync and state updates.
   * @internal called by SendspinCore on transport close, not part of the public API.
   */
  resetActivation(preserveActiveRoles = false): void {
    this.activated = false;
    if (!preserveActiveRoles) {
      this.newConnection = true;
      this.roles.deactivateAll();
    }
    this.timeSyncManager.stop();
    this.stateManager.clearStateUpdateInterval();
  }

  // The first metadata after the role was added applies at once. Until the clock
  // syncs, the filter has no estimate to translate a later timestamp with, so
  // the update is held until then.
  private applyMetadata(metadata: ServerStateMetadata): void {
    const isFirst = this.awaitingFirstMetadata;
    this.awaitingFirstMetadata = false;
    let metadataDelayMs: number | null = 0;
    if (metadata && !isFirst) {
      metadataDelayMs = this.timeFilter.is_synchronized
        ? this.metadataDelayMs(metadata.timestamp)
        : null;
    }
    this.stateManager.updateServerState({ metadata }, metadataDelayMs);
  }

  private metadataDelayMs(timestampUs: number): number {
    const localUs = this.timeFilter.computeClientTime(timestampUs);
    return (localUs - performance.now() * 1000) / 1000;
  }

  private handleStreamStart(format: StreamFormat): void {
    const isFormatUpdate = this.stateManager.currentStreamFormat !== null;

    this.stateManager.currentStreamFormat = format;
    console.log(
      isFormatUpdate
        ? "Sendspin: Stream format updated"
        : "Sendspin: Stream started",
      format,
    );
    console.log(
      `Sendspin: Codec=${format.codec.toUpperCase()}, ` +
        `SampleRate=${format.sample_rate}Hz, ` +
        `Channels=${format.channels}, ` +
        `BitDepth=${format.bit_depth}bit`,
    );

    this.streamHandler.handleStreamStart(format, isFormatUpdate);

    this.stateManager.isPlaying = true;

    // Explicitly set playbackState for Android (if mediaSession available)
    if (typeof navigator !== "undefined" && navigator.mediaSession) {
      navigator.mediaSession.playbackState = "playing";
    }
  }

  private handleStreamClear(fromTimestampUs?: number): void {
    console.log(
      fromTimestampUs === undefined
        ? "Sendspin: Stream clear (seek)"
        : `Sendspin: Stream clear from ${fromTimestampUs}`,
    );
    this.streamHandler.handleStreamClear(fromTimestampUs);
  }

  private endPlayerStream(): void {
    this.streamHandler.handleStreamEnd();

    this.stateManager.currentStreamFormat = null;
    this.stateManager.isPlaying = false;

    if (typeof navigator !== "undefined" && navigator.mediaSession) {
      navigator.mediaSession.playbackState = "paused";
    }
  }

  // Handle server commands
  private handleServerCommand(playerCommand: PlayerCommand): void {
    if (!this.playerCommands.includes(playerCommand.command)) return;
    switch (playerCommand.command) {
      case "volume":
        // Set volume command
        if (playerCommand.volume !== undefined) {
          this.stateManager.volume = playerCommand.volume;
          this.streamHandler.handleVolumeUpdate();
          // Notify external handler for hardware volume
          if (this.useHardwareVolume && this.onVolumeCommand) {
            this.onVolumeCommand(playerCommand.volume, this.stateManager.muted);
          }
        }
        break;

      case "mute":
        // Mute/unmute command - uses boolean mute field
        if (playerCommand.mute !== undefined) {
          this.stateManager.muted = playerCommand.mute;
          this.streamHandler.handleVolumeUpdate();
          // Notify external handler for hardware volume
          if (this.useHardwareVolume && this.onVolumeCommand) {
            this.onVolumeCommand(this.stateManager.volume, playerCommand.mute);
          }
        }
        break;

      case "set_output_delay": {
        const delay = playerCommand.output_delay_ms;
        if (typeof delay === "number" && isFinite(delay)) {
          const clamped = clampSyncDelayMs(delay);
          this.streamHandler.handleSyncDelayChange(clamped);
          this.onDelayCommand?.(clamped);
        }
        break;
      }

      default:
        return;
    }

    // Reset periodic timer first, then send state with commanded values.
    // Skip hardware read to avoid race where hardware hasn't applied the volume yet.
    this.restartStateUpdateInterval();
    this.sendStateUpdate(true);
  }

  get supportedFormats(): SupportedFormat[] {
    this.advertisedFormats ??= getSupportedFormats(this.codecs);
    return this.advertisedFormats.map((format) => ({ ...format }));
  }

  private playerSupport(): object {
    const supportedFormats = this.supportedFormats;
    return {
      supported_formats: supportedFormats,
      buffer_capacity:
        this.bufferCapacity ?? getDefaultBufferCapacity(supportedFormats),
    };
  }

  // client_id and version live in client/init, not the hello.
  sendClientHello(): void {
    this.sender.sendControl(this.hello);
  }

  private clientHello(): ClientHello {
    return {
      type: "client/hello" as MessageType.CLIENT_HELLO,
      payload: {
        name: this.clientName,
        supported_roles: this.roles.supportedRoles,
        supported_pair_methods: this.helloContext.pairMethods(),
        unpaired_access: { enabled: this.helloContext.unpairedAccess },
        device_info: {
          product_name: this.productName,
          manufacturer: this.manufacturer,
          software_version: this.softwareVersion,
        },
        ...this.roles.helloSupport,
      },
    };
  }

  setRequiredLeadTimeMs(leadTimeMs: number): void {
    this.requiredLeadTimeMs = toBufferMs(leadTimeMs, "requiredLeadTimeMs");
    this.sendStateUpdate();
  }

  setMinBufferMs(minBufferMs: number): void {
    this.minBufferMs = toBufferMs(
      minBufferMs,
      "minBufferMs",
      MAX_MIN_BUFFER_MS,
    );
    this.sendStateUpdate();
  }

  get preferredFormat(): SupportedFormat | null {
    return this.formatPreference && { ...this.formatPreference };
  }

  setPreferredFormat(format: SupportedFormat | null): void {
    if (format === null) {
      this.formatPreference = null;
    } else {
      const match = findSupportedFormat(this.supportedFormats, format);
      if (!match) {
        throw new RangeError(
          `Format ${JSON.stringify(format)} is not one of the advertised supported_formats`,
        );
      }
      this.formatPreference = match;
    }
    this.sendStateUpdate();
  }

  // Send the full state, skipped when identical to the last one sent.
  // When skipHardwareRead is true, use stateManager values instead of reading from hardware.
  // This avoids race conditions when responding to volume commands.
  sendStateUpdate(skipHardwareRead = false): void {
    if (!this.activated) return;
    // The time sync manager sends the held state once the clock first syncs.
    if (!this.timeFilter.is_synchronized) return;
    this.skipHardwareRead = skipHardwareRead;
    const payload: ClientState["payload"] = {
      available: true,
      ...this.roles.clientStateObjects(),
    };
    this.skipHardwareRead = false;

    const serialized = JSON.stringify(payload);
    if (serialized === this.lastSentState) return;
    this.lastSentState = serialized;
    this.lastSentPlayer = payload.player ?? null;

    const message: ClientState = {
      type: "client/state" as MessageType.CLIENT_STATE,
      payload,
    };
    this.sender.sendControl(message);
  }

  /** The required_lead_time_ms last sent to the server. */
  get reportedLeadTimeMs(): number | null {
    return this.lastSentPlayer?.required_lead_time_ms ?? null;
  }

  /** Report the lead time again when the output buffer changed it. */
  outputBufferChanged(): void {
    if (this.leadTimeMs() === this.reportedLeadTimeMs) return;
    // Hardware can still read the old volume right after a volume command.
    this.keepLastVolume = true;
    this.sendStateUpdate();
    this.keepLastVolume = false;
  }

  // Audio already in the output buffer still plays after a stream/clear.
  private leadTimeMs(): number {
    const bufferMs = this.streamHandler.measureOutputBufferMs();
    if (bufferMs === 0) return this.requiredLeadTimeMs;
    return Math.max(
      this.requiredLeadTimeMs,
      bufferMs + OUTPUT_BUFFER_MARGIN_MS,
    );
  }

  private playerState(): ClientStatePlayer {
    let volume = this.stateManager.volume;
    let muted = this.stateManager.muted;
    if (this.keepLastVolume && this.lastSentPlayer) {
      ({ volume = volume, muted = muted } = this.lastSentPlayer);
    } else if (
      !this.skipHardwareRead &&
      this.useHardwareVolume &&
      this.getExternalVolume
    ) {
      const externalVol = this.getExternalVolume();
      if (!Number.isNaN(externalVol.volume))
        volume = clampVolume(externalVol.volume);
      muted = externalVol.muted;
    }
    const state: ClientStatePlayer = {
      volume,
      muted,
      output_delay_ms: clampSyncDelayMs(this.streamHandler.getSyncDelayMs()),
      required_lead_time_ms: this.leadTimeMs(),
      min_buffer_ms: this.minBufferMs,
      supported_commands: this.playerCommands,
    };
    if (this.formatPreference) state.format = this.formatPreference;
    return state;
  }

  // Send goodbye message before disconnecting
  sendGoodbye(reason: GoodbyeReason): void {
    this.sender.sendControl({
      type: "client/goodbye" as MessageType.CLIENT_GOODBYE,
      payload: {
        reason,
      },
    } satisfies ClientGoodbye);
  }

  sendLeave(): void {
    if (!this.activated) return;
    this.sender.sendControl({
      type: "client/leave" as MessageType.CLIENT_LEAVE,
      payload: {},
    } satisfies ClientLeave);
  }

  // Send controller command to server
  sendCommand<T extends ControllerCommand>(
    command: T,
    params: ControllerCommands[T],
  ): void {
    let fields = params as object;
    if (command === "volume") {
      const { volume } = params as ControllerCommands["volume"];
      fields = { volume: clampVolume(volume) };
    } else if (command === "seek") {
      const { position_ms } = params as ControllerCommands["seek"];
      const max =
        this.stateManager.serverState.controller?.seek_max_ms ?? Infinity;
      fields = {
        position_ms: Math.min(max, Math.max(0, Math.round(position_ms))),
      };
    } else if (command === "seek_relative") {
      const { offset_ms } = params as ControllerCommands["seek_relative"];
      fields = { offset_ms: Math.round(offset_ms) };
    }
    this.controllerSession?.sendCommand({ command, ...fields });
  }
}
