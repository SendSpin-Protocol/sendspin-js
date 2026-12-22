import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SendspinPlayer } from "../../src/index";

class FakeAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  currentTime = 0;
  destination = {};
  gainTargets: number[] = [];
  createGain() {
    const setTargetAtTime = (target: number) =>
      void this.gainTargets.push(target);
    return { gain: { value: 1, setTargetAtTime }, connect() {} };
  }
  suspend() {
    this.state = "suspended";
    return Promise.resolve();
  }
  resume() {
    this.state = "running";
    return Promise.resolve();
  }
  close() {
    this.state = "closed";
    return Promise.resolve();
  }
}

const contexts: FakeAudioContext[] = [];

function createPlayer(): SendspinPlayer {
  return new SendspinPlayer({ webSocket: {} as never, storage: null });
}

beforeEach(() => {
  contexts.length = 0;
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("AudioContext", function () {
    const ctx = new FakeAudioContext();
    contexts.push(ctx);
    return ctx;
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SendspinPlayer audio lifecycle", () => {
  it("keeps its AudioContext running across disconnect", async () => {
    const player = createPlayer();
    await player.unlock();

    player.disconnect("user_request");
    expect(contexts[0].state).toBe("running");

    await player.unlock();
    expect(contexts).toHaveLength(1);
  });

  it("closes its AudioContext on destroy", async () => {
    const player = createPlayer();
    await player.unlock();

    player.destroy("user_request");

    expect(contexts[0].state).toBe("closed");
  });

  it("silences audio and calls onOutputHold while a pairing window is open", async () => {
    const onOutputHold = vi.fn();
    const onStateChange = vi.fn();
    const player = new SendspinPlayer({
      webSocket: {} as never,
      storage: null,
      onPairingCode: () => undefined,
      onOutputHold,
      onStateChange,
    });
    await player.unlock();
    const target = () => contexts[0].gainTargets.at(-1);
    expect(target()).toBe(1);

    player.openPairingWindow();
    expect(target()).toBe(0);
    expect(onOutputHold).toHaveBeenLastCalledWith(true);
    expect([player.volume, player.muted]).toEqual([100, false]);
    expect(onStateChange).not.toHaveBeenCalled();

    player.disconnect("user_request");
    expect(target()).toBe(0);
    player.destroy();
    expect(target()).toBe(1);
    expect(onOutputHold.mock.calls).toEqual([[true], [false]]);
  });

  it("closes an open pairing window on destroy", () => {
    vi.useFakeTimers();
    const player = createPlayer();
    player.openPairingWindow();
    player.disconnect("user_request");
    expect(vi.getTimerCount()).toBe(1);

    player.destroy("user_request");
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("with undecoded audio", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let core: any;
    let player: SendspinPlayer;

    beforeEach(() => {
      player = createPlayer();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      core = (player as any).core;
      core._timeFilter.update(0, 500, 1_000_000);
      core._stateManager.currentStreamFormat = {
        codec: "pcm",
        sample_rate: 48000,
        channels: 2,
        bit_depth: 16,
      };
      core._stateManager.isPlaying = true;
    });

    afterEach(() => player.disconnect());

    const pushChunk = (serverTimeUs: number): void => {
      const chunk = new Uint8Array(17);
      chunk[0] = 4;
      new DataView(chunk.buffer).setBigInt64(1, BigInt(serverTimeUs));
      core.handleBinaryMessage(chunk.buffer);
    };

    const pushChunkAhead = (aheadUs: number): number => {
      const serverTimeUs = core.getCurrentServerTimeUs() + aheadUs;
      pushChunk(serverTimeUs);
      return serverTimeUs;
    };

    it("decodes as far ahead as the scheduling horizon", async () => {
      const handleDecodedChunk = vi
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn((player as any).scheduler, "handleDecodedChunk")
        .mockImplementation(() => {});

      pushChunkAhead(15_000_000);

      await vi.waitFor(() => expect(handleDecodedChunk).toHaveBeenCalled());
    });

    describe("pacing", () => {
      let handleDecodedChunk: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        handleDecodedChunk = vi
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .spyOn((player as any).scheduler, "handleDecodedChunk")
          .mockImplementation(() => {}) as never;
      });

      const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

      it("holds audio until the clock syncs, then decodes it", async () => {
        const serverTimeUs = core.getCurrentServerTimeUs() + 1_000_000;
        core._timeFilter.reset();
        pushChunk(serverTimeUs);
        await settle();
        expect(handleDecodedChunk).not.toHaveBeenCalled();

        core._timeFilter.update(0, 500, 1_000_000);
        core.handleTimeSynchronized();

        await vi.waitFor(() =>
          expect(handleDecodedChunk).toHaveBeenCalledOnce(),
        );
      });

      it("decodes earlier once the output delay grows", async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const leadSec = (player as any).scheduler.getDecodeLeadSec();
        pushChunkAhead((leadSec + 3) * 1_000_000);
        await settle();
        expect(handleDecodedChunk).not.toHaveBeenCalled();

        player.setSyncDelay(5000);

        await vi.waitFor(() =>
          expect(handleDecodedChunk).toHaveBeenCalledOnce(),
        );
      });

      it("disconnect drops audio that was not decoded yet", async () => {
        const serverTimeUs = core.getCurrentServerTimeUs() + 1_000_000;
        core._timeFilter.reset();
        pushChunk(serverTimeUs);

        player.disconnect();
        core._timeFilter.update(0, 500, 1_000_000);
        core.handleTimeSynchronized();
        await settle();

        expect(handleDecodedChunk).not.toHaveBeenCalled();
      });
    });

    it("wakes the decode queue when a scheduled chunk finishes playing", () => {
      const wake = vi.spyOn(core, "_wakeDecoder");

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (player as any).scheduler.onSourceEnded();

      expect(wake).toHaveBeenCalledOnce();
    });

    it("keeps playing after a connection drop until that audio has played", () => {
      pushChunkAhead(60_000_000);

      core.onTransportClose();

      expect(player.isPlaying).toBe(true);
    });

    it("stops after a connection drop when a clear discarded that audio", () => {
      core.handleStreamClear(pushChunkAhead(60_000_000));

      core.onTransportClose();

      expect(player.isPlaying).toBe(false);
    });
  });
});
