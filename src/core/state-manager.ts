import type {
  PlayerState,
  StreamFormat,
  ServerStatePayload,
  ServerStateMetadata,
  GroupUpdatePayload,
} from "../types.js";
import { cleanTextFields } from "./plain-text.js";
import type { VolumeStore } from "./volume-store.js";

export function clampVolume(volume: number): number {
  return Math.max(0, Math.min(100, Math.round(volume)));
}

/**
 * Apply a diff to an object, returning a new copy.
 * - Fields from diff are merged into the copy
 * - null values delete the key from the result
 * - Nested objects are merged recursively (one level deep)
 */
function applyDiff<T extends object>(existing: T, diff: Partial<T>): T {
  const result = { ...existing };
  for (const key of Object.keys(diff) as (keyof T)[]) {
    const value = diff[key];
    if (value === null) {
      delete result[key];
    } else if (value !== undefined) {
      // If both existing and new value are plain objects, merge recursively
      const existingValue = result[key];
      if (
        typeof value === "object" &&
        !Array.isArray(value) &&
        typeof existingValue === "object" &&
        existingValue !== null &&
        !Array.isArray(existingValue)
      ) {
        result[key] = applyDiff(
          existingValue as object,
          value as object,
        ) as T[keyof T];
      } else {
        result[key] = value as T[keyof T];
      }
    }
  }
  return result;
}

export class StateManager {
  private _volume: number = 100;
  private _muted: boolean = false;
  /** Whether pairing silences all server audio. The reported volume and mute stay as they are. */
  outputHeld: boolean = false;
  private _playerState: PlayerState = "synchronized";
  private _isPlaying: boolean = false;
  private _currentStreamFormat: StreamFormat | null = null;
  private _streamStartServerTime: number = 0;
  private _streamStartAudioTime: number = 0;
  private _streamGeneration: number = 0;
  private partialClears: { generation: number; fromUs: number }[] = [];

  // Cached server state (from server/state messages)
  private _serverState: ServerStatePayload = {};
  private pendingMetadataTimer: ReturnType<typeof setTimeout> | null = null;
  private heldMetadata: ServerStateMetadata[] = [];

  // Cached group state (from group/update messages)
  private _groupState: GroupUpdatePayload = {};

  // Interval references for cleanup
  private timeSyncInterval: ReturnType<typeof setTimeout> | null = null;
  private stateUpdateInterval: ReturnType<typeof setTimeout> | null = null;

  // Callback for state changes
  private onStateChangeCallback?: (state: {
    isPlaying: boolean;
    volume: number;
    muted: boolean;
    playerState: PlayerState;
    serverState: ServerStatePayload;
    groupState: GroupUpdatePayload;
  }) => void;

  constructor(
    onStateChange?: (state: {
      isPlaying: boolean;
      volume: number;
      muted: boolean;
      playerState: PlayerState;
      serverState: ServerStatePayload;
      groupState: GroupUpdatePayload;
    }) => void,
    private volumeStore?: VolumeStore,
  ) {
    this.onStateChangeCallback = onStateChange;
    const stored = volumeStore?.load();
    if (stored?.volume != null) this._volume = clampVolume(stored.volume);
    if (stored?.muted != null) this._muted = stored.muted;
  }

  // Volume & Mute
  get volume(): number {
    return this._volume;
  }

  set volume(value: number) {
    this._volume = clampVolume(value);
    this.volumeStore?.saveVolume(this._volume);
    this.notifyStateChange();
  }

  get muted(): boolean {
    return this._muted;
  }

  set muted(value: boolean) {
    this._muted = value;
    this.volumeStore?.saveMuted(value);
    this.notifyStateChange();
  }

  // Player State
  get playerState(): PlayerState {
    return this._playerState;
  }

  set playerState(value: PlayerState) {
    this._playerState = value;
    this.notifyStateChange();
  }

  // Playing State
  get isPlaying(): boolean {
    return this._isPlaying;
  }

  set isPlaying(value: boolean) {
    this._isPlaying = value;
    this.notifyStateChange();
  }

  // Stream Format
  get currentStreamFormat(): StreamFormat | null {
    return this._currentStreamFormat;
  }

  set currentStreamFormat(value: StreamFormat | null) {
    this._currentStreamFormat = value;
  }

  // Stream Anchoring (for timestamp-based scheduling)
  get streamStartServerTime(): number {
    return this._streamStartServerTime;
  }

  set streamStartServerTime(value: number) {
    this._streamStartServerTime = value;
  }

  get streamStartAudioTime(): number {
    return this._streamStartAudioTime;
  }

  set streamStartAudioTime(value: number) {
    this._streamStartAudioTime = value;
  }

  // Reset stream anchors (called on stream start)
  resetStreamAnchors(): void {
    this._streamStartServerTime = 0;
    this._streamStartAudioTime = 0;
    this._streamGeneration++;
    this.partialClears = [];
  }

  /** Starts a new generation and drops earlier-generation chunks timestamped at or after fromUs. */
  clearStreamFrom(fromUs: number): void {
    this.partialClears.push({ generation: this._streamGeneration, fromUs });
    this._streamGeneration++;
  }

  // Get current stream generation
  get streamGeneration(): number {
    return this._streamGeneration;
  }

  /** Generation of the last full clear. Chunks from earlier generations are stale. */
  get firstLiveGeneration(): number {
    return this._streamGeneration - this.partialClears.length;
  }

  isChunkLive(generation: number, serverTimeUs: number): boolean {
    if (generation === this._streamGeneration) return true;
    if (generation < this.firstLiveGeneration) return false;
    return this.partialClears.every(
      (clear) => clear.generation < generation || serverTimeUs < clear.fromUs,
    );
  }

  // Interval management
  setTimeSyncInterval(interval: number): void {
    this.clearTimeSyncInterval();
    this.timeSyncInterval = interval;
  }

  clearTimeSyncInterval(): void {
    if (this.timeSyncInterval !== null) {
      clearTimeout(this.timeSyncInterval);
      this.timeSyncInterval = null;
    }
  }

  setStateUpdateInterval(interval: number): void {
    this.clearStateUpdateInterval();
    this.stateUpdateInterval = interval;
  }

  clearStateUpdateInterval(): void {
    if (this.stateUpdateInterval !== null) {
      clearInterval(this.stateUpdateInterval);
      this.stateUpdateInterval = null;
    }
  }

  clearAllIntervals(): void {
    this.clearTimeSyncInterval();
    this.clearStateUpdateInterval();
  }

  // Reset all state except volume and mute (called on disconnect)
  reset(): void {
    this._playerState = "synchronized";
    this._isPlaying = false;
    this._currentStreamFormat = null;
    this._streamStartServerTime = 0;
    this._streamStartAudioTime = 0;
    this.clearPendingMetadata();
    this._serverState = {};
    this._groupState = {};
    this.clearAllIntervals();
  }

  // Notify callback of state changes
  private notifyStateChange(): void {
    if (this.onStateChangeCallback) {
      this.onStateChangeCallback({
        isPlaying: this._isPlaying,
        volume: this._volume,
        muted: this._muted,
        playerState: this._playerState,
        serverState: this._serverState,
        groupState: this._groupState,
      });
    }
  }

  // Replace each included role object, holding delayed metadata as the single pending update.
  // A null delay holds the metadata until applyHeldMetadata.
  updateServerState(
    update: ServerStatePayload,
    metadataDelayMs: number | null = 0,
  ): void {
    let applied = update;
    if (update.metadata !== undefined) {
      const { metadata: received, ...rest } = update;
      const metadata =
        received &&
        cleanTextFields(received, ["title", "artist", "album_artist", "album"]);
      applied = { ...rest, metadata };
      if (metadataDelayMs === null) {
        this.heldMetadata.push(metadata);
        applied = rest;
      } else {
        this.clearPendingMetadata();
        if (metadataDelayMs > 0) {
          this.schedulePendingMetadata(metadata, metadataDelayMs);
          applied = rest;
        }
      }
    }
    if (Object.keys(applied).length === 0) return;
    this._serverState = { ...this._serverState, ...applied };
    this.notifyStateChange();
  }

  // Apply held metadata as if each update arrived now in order, notifying once.
  applyHeldMetadata(delayMs: (timestampUs: number) => number): void {
    let due: ServerStateMetadata | undefined;
    let pending: { metadata: ServerStateMetadata; delayMs: number } | undefined;
    for (const metadata of this.heldMetadata) {
      const delay = delayMs(metadata.timestamp);
      if (delay > 0) {
        pending = { metadata, delayMs: delay };
      } else {
        due = metadata;
        pending = undefined;
      }
    }
    this.heldMetadata = [];
    if (pending)
      this.schedulePendingMetadata(pending.metadata, pending.delayMs);
    if (!due) return;
    this._serverState = { ...this._serverState, metadata: due };
    this.notifyStateChange();
  }

  private schedulePendingMetadata(
    metadata: ServerStateMetadata,
    delayMs: number,
  ): void {
    this.pendingMetadataTimer = setTimeout(() => {
      this.pendingMetadataTimer = null;
      this._serverState = { ...this._serverState, metadata };
      this.notifyStateChange();
    }, delayMs);
  }

  discardRoleState(families: string[]): void {
    if (families.includes("metadata")) this.clearPendingMetadata();
    if (!families.some((family) => family in this._serverState)) return;
    this._serverState = Object.fromEntries(
      Object.entries(this._serverState).filter(
        ([key]) => !families.includes(key),
      ),
    ) as ServerStatePayload;
    this.notifyStateChange();
  }

  clearConnectionState(): void {
    this.clearPendingMetadata();
    if (
      Object.keys(this._serverState).length === 0 &&
      Object.keys(this._groupState).length === 0
    )
      return;
    this._serverState = {};
    this._groupState = {};
    this.notifyStateChange();
  }

  private clearPendingMetadata(): void {
    this.heldMetadata = [];
    if (this.pendingMetadataTimer !== null) {
      clearTimeout(this.pendingMetadataTimer);
      this.pendingMetadataTimer = null;
    }
  }

  // Update group state (merges delta, null clears fields)
  updateGroupState(update: GroupUpdatePayload): void {
    this._groupState = applyDiff(
      this._groupState,
      cleanTextFields(update, ["group_name"]),
    );
    this.notifyStateChange();
  }

  // Getters for cached state
  get serverState(): ServerStatePayload {
    return this._serverState;
  }

  get groupState(): GroupUpdatePayload {
    return this._groupState;
  }
}
