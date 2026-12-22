/**
 * Unit tests for TimeSyncManager (NTP-style burst → Kalman filter feeder).
 *
 * Drives the burst state machine with a stubbed performance.now and a fake
 * MessageSender so the NTP arithmetic, candidate selection, and
 * timeout/abort paths are exercised deterministically.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { TimeSyncManager } from "../../src/core/time-sync-manager";
import type { MessageSender } from "../../src/core/protocol-handler";
import type { StateManager } from "../../src/core/state-manager";
import type { SendspinTimeFilter } from "../../src/core/time-filter";
import type { ServerTime } from "../../src/types";

describe("TimeSyncManager", () => {
  let send: ReturnType<typeof vi.fn>;
  let update: ReturnType<typeof vi.fn>;
  let mgr: TimeSyncManager;
  let nowMs: number;

  // T1 (client_transmitted) of every probe sent so far, in order.
  const sentT1 = (): number[] =>
    send.mock.calls.map((c) => c[0].payload.client_transmitted);
  const lastT1 = (): number => {
    const all = sentT1();
    return all[all.length - 1];
  };

  const respond = (
    t1: number,
    t2: number,
    t3: number,
    t4 = nowMs * 1000,
  ): void => {
    mgr.handleServerTime(
      {
        type: "server/time",
        payload: {
          client_transmitted: t1,
          server_received: t2,
          server_transmitted: t3,
        },
      } as unknown as ServerTime,
      t4,
    );
  };

  beforeEach(() => {
    vi.useFakeTimers();
    nowMs = 1;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);

    send = vi.fn();
    update = vi.fn();
    const sender: MessageSender = { sendControl: send, sendBinary: vi.fn() };
    const stateManager = {
      setTimeSyncInterval: vi.fn(),
      clearTimeSyncInterval: vi.fn(),
    } as unknown as StateManager;
    const timeFilter = { update } as unknown as SendspinTimeFilter;

    mgr = new TimeSyncManager(sender, stateManager, timeFilter, vi.fn());
  });

  afterEach(() => {
    mgr.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("computes the NTP offset over a full burst and updates the filter once", () => {
    // Hold T2-T1 and T3-T4 constant so every sample yields the same
    // measurement ((a+b)/2) and rtt (a-b), regardless of absolute clocks.
    const a = 2000;
    const b = 1000;
    const recvMs = [10, 20, 30, 40, 50, 60, 70, 80];

    mgr.startAndSchedule();

    for (let i = 0; i < 8; i++) {
      const t1 = lastT1();
      const t4 = recvMs[i] * 1000;
      // Processing runs after delivery, which must not shift T4.
      nowMs = recvMs[i] + 5;
      respond(t1, t1 + a, t4 + b, t4);
    }

    // measurement = (a + b) / 2, maxError = (a - b) / 2. Every sample
    // is equivalent so any may be selected. Don't pin which t4 wins here
    // (selection is covered by the next test).
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(1500, 500, expect.any(Number));
  });

  it("selects the lowest max_error above 0 and skips 0 and negative ones", () => {
    // Per-probe (a, b): measurement = (a+b)/2, max_error = (a-b)/2, both truncated.
    const a = [3000, 3000, 3000, 3000, 10000, 10000, 10000, 10000];
    const b = [3100, 3000, 2000, 2599, 0, 0, 0, 0];
    const recvMs = [10, 20, 30, 40, 50, 60, 70, 80];

    mgr.startAndSchedule();

    for (let i = 0; i < 8; i++) {
      const t1 = lastT1();
      nowMs = recvMs[i];
      const t4 = recvMs[i] * 1000;
      respond(t1, t1 + a[i], t4 + b[i]);
    }

    // Probe 3 has the lowest max_error above 0 (200), so its measurement and t4 are used.
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(2799, 200, 40000);
  });

  it("feeds nothing when no max_error in the burst is above 0", () => {
    // rtt = a-b of 1 truncates max_error to 0, and of -100 makes it negative.
    const b = [2999, 3100, 2999, 3100, 2999, 3100, 2999, 3100];

    mgr.startAndSchedule();

    for (let i = 0; i < 8; i++) {
      const t1 = lastT1();
      nowMs = (i + 1) * 10;
      respond(t1, t1 + 3000, nowMs * 1000 + b[i]);
    }

    expect(sentT1()).toHaveLength(8);
    expect(update).not.toHaveBeenCalled();
  });

  it("ignores an out-of-order response and does not advance the burst", () => {
    mgr.startAndSchedule();
    expect(sentT1()).toHaveLength(1);

    respond(lastT1() + 999999, 1, 1);

    expect(sentT1()).toHaveLength(1);
    expect(update).not.toHaveBeenCalled();
  });

  it("aborts the burst when a probe times out", () => {
    mgr.startAndSchedule();
    const t1 = lastT1();

    nowMs += 2000;
    vi.advanceTimersByTime(2000);

    // Burst is aborted: a late response for the in-flight probe is ignored
    // and no further probe is sent.
    respond(t1, t1 + 2000, t1 + 3000);
    expect(update).not.toHaveBeenCalled();
    expect(sentT1()).toHaveLength(1);

    // The next burst still starts 9 s after the aborted one started.
    vi.advanceTimersByTime(6999);
    expect(sentT1()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sentT1()).toHaveLength(2);
  });
});

describe("TimeSyncManager extra", () => {
  let send: ReturnType<typeof vi.fn>;
  let update: ReturnType<typeof vi.fn>;
  let mgr: TimeSyncManager;
  let nowMs: number;
  let setIntervalSpy: ReturnType<typeof vi.fn>;

  const sentT1 = (): number[] =>
    send.mock.calls.map((c) => c[0].payload.client_transmitted);
  const lastT1 = (): number => {
    const all = sentT1();
    return all[all.length - 1];
  };
  const respond = (
    t1: number,
    t2: number,
    t3: number,
    t4 = nowMs * 1000,
  ): void => {
    mgr.handleServerTime(
      {
        type: "server/time",
        payload: {
          client_transmitted: t1,
          server_received: t2,
          server_transmitted: t3,
        },
      } as unknown as ServerTime,
      t4,
    );
  };

  beforeEach(() => {
    vi.useFakeTimers();
    nowMs = 1;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);

    send = vi.fn();
    update = vi.fn();
    setIntervalSpy = vi.fn();

    const sender: MessageSender = { sendControl: send, sendBinary: vi.fn() };
    const stateManager = {
      setTimeSyncInterval: setIntervalSpy,
      clearTimeSyncInterval: vi.fn(),
    } as unknown as StateManager;
    const timeFilter = { update } as unknown as SendspinTimeFilter;

    mgr = new TimeSyncManager(sender, stateManager, timeFilter, vi.fn());
  });

  afterEach(() => {
    mgr.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("starts the next burst less than 10s after the previous one started", () => {
    mgr.startAndSchedule();

    // Complete the first full burst (8 probes).
    const runBurst = () => {
      for (let i = 0; i < 8; i++) {
        const t1 = lastT1();
        nowMs += 1;
        respond(t1, t1 + 1000, nowMs * 1000 + 500);
      }
    };
    runBurst();
    expect(update).toHaveBeenCalledTimes(1);
    const afterFirst = send.mock.calls.length;
    expect(afterFirst).toBe(8);

    // A second burst starts before 10s have passed.
    vi.advanceTimersByTime(9999);
    expect(send.mock.calls.length).toBe(afterFirst + 1);
    runBurst();
    expect(update).toHaveBeenCalledTimes(2);
  });

  it.each([
    { replyMs: 1000, gapMs: 9000 },
    { replyMs: 1200, gapMs: 9600 },
    { replyMs: 1500, gapMs: 12000 },
  ])(
    "starts bursts $gapMs ms apart when replies take $replyMs ms",
    ({ replyMs, gapMs }) => {
      vi.setSystemTime(1000);
      vi.mocked(performance.now).mockImplementation(() => Date.now());
      const burstStarts: number[] = [];
      send.mockImplementation((msg) => {
        if (send.mock.calls.length % 8 === 1) burstStarts.push(Date.now());
        const t1 = msg.payload.client_transmitted;
        setTimeout(
          () => respond(t1, t1 + 1000, t1 + 1000, Date.now() * 1000),
          replyMs,
        );
      });

      mgr.startAndSchedule();
      vi.advanceTimersByTime(4 * gapMs);

      const gaps = burstStarts.slice(1).map((t, i) => t - burstStarts[i]);
      expect(gaps).toEqual([gapMs, gapMs, gapMs, gapMs]);
      expect(update).toHaveBeenCalledTimes(4);
    },
  );

  it("sends client/time with only type and client_transmitted (spec shape)", () => {
    mgr.startAndSchedule();
    const msg = send.mock.calls[0][0];
    expect(msg.type).toBe("client/time");
    expect(Object.keys(msg.payload)).toEqual(["client_transmitted"]);
    expect(typeof msg.payload.client_transmitted).toBe("number");
    // client_transmitted is in microseconds: now=1ms -> 1000us.
    expect(msg.payload.client_transmitted).toBe(1000);
  });
});
