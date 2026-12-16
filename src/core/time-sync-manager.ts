import type { SendspinTimeFilter } from "./time-filter.js";
import type { StateManager } from "./state-manager.js";
import type { MessageSender } from "./protocol-handler.js";
import type { ClientTime, MessageType, ServerTime } from "../types.js";

const TIME_SYNC_BURST_SIZE = 8;
// Stays under the spec's 10 s maximum between burst starts, leaving room for timer lateness.
const TIME_SYNC_BURST_INTERVAL_MS = 9000;
const TIME_SYNC_REQUEST_TIMEOUT_MS = 2000;

interface TimeSyncSample {
  measurement: number;
  t4: number;
  maxError: number;
}

export class TimeSyncManager {
  private timeSyncBurstActive = false;
  private timeSyncBurstStartedAtMs = 0;
  private timeSyncBurstSentCount = 0;
  private timeSyncInFlightClientTransmitted: number | null = null;
  private timeSyncInFlightTimeout: ReturnType<typeof setTimeout> | null = null;
  private timeSyncBurstSamples: TimeSyncSample[] = [];

  constructor(
    private sender: MessageSender,
    private stateManager: StateManager,
    private timeFilter: SendspinTimeFilter,
    private onSynchronized: () => void,
  ) {}

  // Start an initial burst. Each burst schedules the next one when it ends.
  startAndSchedule(): void {
    this.stop();
    this.startTimeSyncBurst();
  }

  private startTimeSyncBurst(): void {
    this.timeSyncBurstActive = true;
    this.timeSyncBurstStartedAtMs = performance.now();
    this.timeSyncBurstSentCount = 0;
    this.timeSyncBurstSamples = [];
    this.timeSyncInFlightClientTransmitted = null;
    this.sendNextTimeSyncBurstProbe();
  }

  // Start the next burst one interval after this one started, or at once if this one ran longer.
  private scheduleNextTimeSyncBurst(): void {
    const delayMs =
      this.timeSyncBurstStartedAtMs +
      TIME_SYNC_BURST_INTERVAL_MS -
      performance.now();
    if (delayMs <= 0) {
      this.startTimeSyncBurst();
      return;
    }
    const timeSyncTimeout = globalThis.setTimeout(
      () => this.startTimeSyncBurst(),
      delayMs,
    );
    this.stateManager.setTimeSyncInterval(timeSyncTimeout);
  }

  private sendNextTimeSyncBurstProbe(): void {
    if (
      !this.timeSyncBurstActive ||
      this.timeSyncInFlightClientTransmitted !== null
    ) {
      return;
    }

    if (this.timeSyncBurstSentCount >= TIME_SYNC_BURST_SIZE) {
      this.finalizeTimeSyncBurst();
      return;
    }

    const clientTransmitted = this.sendTimeSync();
    this.timeSyncBurstSentCount += 1;
    this.timeSyncInFlightClientTransmitted = clientTransmitted;
    this.armTimeSyncProbeTimeout(clientTransmitted);
  }

  private armTimeSyncProbeTimeout(expectedClientTransmitted: number): void {
    this.clearTimeSyncProbeTimeout();
    this.timeSyncInFlightTimeout = globalThis.setTimeout(() => {
      this.handleTimeSyncProbeTimeout(expectedClientTransmitted);
    }, TIME_SYNC_REQUEST_TIMEOUT_MS);
  }

  private clearTimeSyncProbeTimeout(): void {
    if (this.timeSyncInFlightTimeout !== null) {
      clearTimeout(this.timeSyncInFlightTimeout);
      this.timeSyncInFlightTimeout = null;
    }
  }

  private handleTimeSyncProbeTimeout(expectedClientTransmitted: number): void {
    if (
      !this.timeSyncBurstActive ||
      this.timeSyncInFlightClientTransmitted !== expectedClientTransmitted
    ) {
      return;
    }

    console.warn("Sendspin: Time sync probe timed out, aborting current burst");
    this.abortTimeSyncBurst();
    this.scheduleNextTimeSyncBurst();
  }

  private finalizeTimeSyncBurst(): void {
    this.clearTimeSyncProbeTimeout();

    const wasSynchronized = this.timeFilter.is_synchronized;
    const candidate = this.selectTimeSyncBurstCandidate();
    if (candidate) {
      this.timeFilter.update(
        candidate.measurement,
        candidate.maxError,
        candidate.t4,
      );
    }

    this.timeSyncBurstActive = false;
    this.timeSyncBurstSentCount = 0;
    this.timeSyncInFlightClientTransmitted = null;
    this.timeSyncBurstSamples = [];
    this.scheduleNextTimeSyncBurst();

    if (!wasSynchronized && this.timeFilter.is_synchronized) {
      this.onSynchronized();
    }
  }

  private selectTimeSyncBurstCandidate(): TimeSyncSample | null {
    const usable = this.timeSyncBurstSamples.filter((s) => s.maxError > 0);
    if (usable.length === 0) {
      return null;
    }

    return usable.reduce((best, sample) =>
      sample.maxError < best.maxError ? sample : best,
    );
  }

  private abortTimeSyncBurst(): void {
    this.clearTimeSyncProbeTimeout();
    this.timeSyncBurstActive = false;
    this.timeSyncBurstSentCount = 0;
    this.timeSyncInFlightClientTransmitted = null;
    this.timeSyncBurstSamples = [];
  }

  // Stop all time sync activity (next burst timer + in-flight burst).
  stop(): void {
    this.stateManager.clearTimeSyncInterval();
    this.abortTimeSyncBurst();
  }

  // Handle server/time response
  handleServerTime(message: ServerTime, receivedAtUs: number): void {
    if (
      !this.timeSyncBurstActive ||
      this.timeSyncInFlightClientTransmitted === null
    ) {
      return;
    }

    // Per spec: client_transmitted (T1), server_received (T2), server_transmitted (T3)
    const T1 = message.payload.client_transmitted;
    if (T1 !== this.timeSyncInFlightClientTransmitted) {
      console.warn(
        "Sendspin: Ignoring out-of-order time response",
        T1,
        this.timeSyncInFlightClientTransmitted,
      );
      return;
    }

    const T4 = receivedAtUs;
    const T2 = message.payload.server_received;
    const T3 = message.payload.server_transmitted;

    // NTP offset calculation: measurement = ((T2 - T1) + (T3 - T4)) / 2
    const measurement = Math.trunc((T2 - T1 + (T3 - T4)) / 2);

    // Max error (half of round-trip time): max_error = ((T4 - T1) - (T3 - T2)) / 2
    const maxError = Math.trunc((T4 - T1 - (T3 - T2)) / 2);
    this.timeSyncBurstSamples.push({
      measurement,
      t4: T4,
      maxError,
    });

    this.clearTimeSyncProbeTimeout();
    this.timeSyncInFlightClientTransmitted = null;

    if (this.timeSyncBurstSentCount >= TIME_SYNC_BURST_SIZE) {
      this.finalizeTimeSyncBurst();
      return;
    }

    this.sendNextTimeSyncBurstProbe();
  }

  // Send time synchronization message
  sendTimeSync(clientTimeUs = Math.floor(performance.now() * 1000)): number {
    const message: ClientTime = {
      type: "client/time" as MessageType.CLIENT_TIME,
      payload: {
        client_transmitted: clientTimeUs,
      },
    };
    this.sender.sendControl(message);
    return clientTimeUs;
  }
}
