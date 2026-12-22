import { describe, it, expect, afterEach, vi } from "vitest";
import { DecodeQueue } from "../../src/audio/decode-queue";
import type { StreamFormat } from "../../src/types";

const FORMAT: StreamFormat = {
  codec: "pcm",
  sample_rate: 48000,
  channels: 2,
  bit_depth: 16,
};

function chunk(serverTimeUs: number): ArrayBuffer {
  const data = new Uint8Array(17);
  data[0] = 4;
  new DataView(data.buffer).setBigInt64(1, BigInt(serverTimeUs));
  return data.buffer;
}

describe("DecodeQueue", () => {
  afterEach(() => vi.useRealTimers());

  it("decodes a chunk only once its timestamp is within the lead", async () => {
    vi.useFakeTimers({ now: 0 });
    const decode = vi.fn(async () => {});
    const queue = new DecodeQueue(
      decode,
      () => Date.now() * 1000,
      () => true,
      () => 5,
      (serverTimeUs, serverNowUs) => serverTimeUs >= serverNowUs,
    );

    queue.push(chunk(8_000_000), FORMAT, 0);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(decode).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(decode).toHaveBeenCalledOnce();
  });

  it("decodes chunks that are already due without waiting on timers", async () => {
    vi.useFakeTimers({ now: 10_000 });
    const decode = vi.fn(async () => {});
    const queue = new DecodeQueue(
      decode,
      () => Date.now() * 1000,
      () => true,
      () => 5,
      (serverTimeUs, serverNowUs) => serverTimeUs >= serverNowUs,
    );

    for (let i = 0; i < 3; i++) {
      queue.push(chunk(10_000_000 + i * 20_000), FORMAT, 0);
    }
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          resolve(null);
        };
        channel.port2.postMessage(null);
      });
    }

    expect(decode).toHaveBeenCalledTimes(3);
  });

  it("reads timestamps on both sides of 2^32 us and below zero", async () => {
    const decode = vi.fn(async () => {});
    const seen: number[] = [];
    const queue = new DecodeQueue(
      decode,
      () => -10_000_000,
      (_generation, serverTimeUs) => {
        seen.push(serverTimeUs);
        return false;
      },
      () => 5,
      (serverTimeUs, serverNowUs) => serverTimeUs >= serverNowUs,
    );
    const timestamps = [-1, 0xffffffff, 0x100000000, 2 ** 40 + 0x80000001];

    for (const timestamp of timestamps) {
      queue.push(chunk(timestamp), FORMAT, 0);
    }

    expect(seen).toEqual(timestamps);
  });

  it("gives the event loop a turn after 10 ms of decoding, not after each chunk", async () => {
    vi.useFakeTimers({ now: 10_000 });
    let turns = 0;
    vi.stubGlobal("MessageChannel", function () {
      const port1 = { onmessage: () => {}, close() {} };
      const postMessage = () => {
        turns += 1;
        void Promise.resolve().then(() => port1.onmessage());
      };
      return { port1, port2: { postMessage } };
    });
    const decode = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(4);
    });
    const queue = new DecodeQueue(
      decode,
      () => 0,
      () => true,
      () => 5,
      () => true,
    );

    for (let i = 0; i < 9; i++) queue.push(chunk(i * 25_000), FORMAT, 0);
    await vi.waitFor(() => expect(decode).toHaveBeenCalledTimes(9));

    expect(turns).toBeGreaterThan(0);
    expect(turns).toBeLessThanOrEqual(5);
    vi.unstubAllGlobals();
  });

  it("skips chunks that can no longer play without decoding them", async () => {
    vi.useFakeTimers({ now: 10_000 });
    const decode = vi.fn(async () => {});
    const queue = new DecodeQueue(
      decode,
      () => Date.now() * 1000,
      () => true,
      () => 5,
      (serverTimeUs, serverNowUs) => serverTimeUs >= serverNowUs,
    );
    const late = chunk(9_000_000);
    const due = chunk(10_100_000);

    queue.push(late, FORMAT, 0);
    queue.push(due, FORMAT, 0);
    await vi.advanceTimersByTimeAsync(0);

    expect(decode).toHaveBeenCalledOnce();
    expect(decode.mock.calls[0][0]).toBe(due);
  });
});
