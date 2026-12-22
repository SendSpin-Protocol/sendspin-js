/**
 * Unit tests for application-specific roles, driven through SendspinCore with
 * the transport's send methods replaced by spies.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { SendspinCore } from "../../src/core/core";
import { SendspinPlayer } from "../../src/index";
import type {
  ApplicationRole,
  ApplicationRoleSession,
  SendspinStorage,
} from "../../src/types";

const DISPLAY_V1 = "_example_display@v1";
const DISPLAY_V2 = "_example_display@v2";
const PLAYER_EXPERIMENTAL = "player@_experimental";
const PCM_STREAM = {
  codec: "pcm",
  sample_rate: 48000,
  channels: 2,
  bit_depth: 16,
};

function makeRole(
  id: string,
  overrides: Partial<ApplicationRole> = {},
): ApplicationRole & { session?: ApplicationRoleSession } {
  const role: ApplicationRole & { session?: ApplicationRoleSession } = {
    id,
    binaryMessageIds: [200],
    onActivate: vi.fn((session: ApplicationRoleSession) => {
      role.session = session;
    }),
    onDeactivate: vi.fn(),
    onServerState: vi.fn(),
    onServerCommand: vi.fn(),
    onStreamStart: vi.fn(),
    onStreamClear: vi.fn(),
    onStreamEnd: vi.fn(),
    onBinaryMessage: vi.fn(),
    ...overrides,
  };
  return role;
}

function setup(roles: ApplicationRole[]) {
  const core = new SendspinCore({ url: "ws://h", applicationRoles: roles });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const internals = core as any;
  const sendControl = vi.fn();
  const sendBinary = vi.fn();
  internals.transport.sendControl = sendControl;
  internals.transport.sendBinary = sendBinary;
  const route = (type: string, payload: object) =>
    internals.routeControl({ type, payload }, 0);
  const activate = (activeRoles: string[], activities = ["playback"]) =>
    route("server/activate", { activities, active_roles: activeRoles });
  const deliverBinary = (bytes: number[], receivedAtUs = 0) =>
    internals.transport.cb.onBinaryMessage(
      Uint8Array.from(bytes),
      receivedAtUs,
    );
  const sent = (type: string) =>
    sendControl.mock.calls.filter(([msg]) => msg.type === type);
  return {
    core,
    internals,
    sendControl,
    sendBinary,
    route,
    activate,
    deliverBinary,
    sent,
  };
}

function syncClock(core: SendspinCore): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { timeFilter } = core as any;
  vi.spyOn(timeFilter, "is_synchronized", "get").mockReturnValue(true);
}

let current: SendspinCore | null = null;
function track<T extends { core: SendspinCore }>(t: T): T {
  current = t.core;
  return t;
}

afterEach(() => {
  current?.disconnect();
  current = null;
  vi.restoreAllMocks();
});

describe("application role registration", () => {
  it.each([
    ["a name without a leading underscore", [{ id: "example@v1" }]],
    ["a misspelled spec role", [{ id: "visualiser@_x" }]],
    ["a name every object inherits", [{ id: "constructor@_x" }]],
    ["a spec role with a reserved version", [{ id: "visualizer@v1" }]],
    ["a name without a version", [{ id: "_example" }]],
    ["a built-in role with a reserved version", [{ id: "player@v2" }]],
    [
      "a player binary ID in another role family",
      [{ id: DISPLAY_V1, binaryMessageIds: [4] }],
    ],
    ["the same role twice", [{ id: DISPLAY_V1 }, { id: DISPLAY_V1 }]],
    [
      "a binary ID outside 192-255",
      [{ id: DISPLAY_V1, binaryMessageIds: [191] }],
    ],
    [
      "one binary ID in two role families",
      [
        { id: DISPLAY_V1, binaryMessageIds: [200] },
        { id: "_example_light@v1", binaryMessageIds: [200] },
      ],
    ],
  ])("rejects %s", (_, roles) => {
    expect(
      () => new SendspinCore({ url: "ws://h", applicationRoles: roles }),
    ).toThrow();
  });

  it.each([
    ["player", [4, 5, 6, 7]],
    ["source", [12, 13, 14, 15]],
    ["controller", []],
    ["metadata", []],
    ["artwork", [8, 9, 10, 11]],
    ["visualizer", [16, 17, 18, 19, 20]],
    ["color", []],
  ])("advertises a custom version of the %s role", (name, binaryMessageIds) => {
    const id = `${name}@_x`;
    const { route, sent } = track(
      setup([
        makeRole(id, {
          binaryMessageIds: [...binaryMessageIds, 200],
          support: { size: 1 },
        }),
      ]),
    );
    route("server/hello", { name: "Server" });

    const hello = sent("client/hello")[0][0].payload;
    expect(hello.supported_roles).toContain(id);
    expect(hello[`${id}_support`]).toEqual({ size: 1 });
  });

  it.each([
    ["player", [3, 8]],
    ["source", [11, 16]],
    ["controller", [4]],
    ["metadata", [4]],
    ["artwork", [7, 12]],
    ["visualizer", [15, 21, 23, 24]],
    ["color", [16]],
  ])("rejects binary IDs outside the %s role", (name, ids) => {
    for (const binaryId of ids) {
      expect(() =>
        setup([{ id: `${name}@_x`, binaryMessageIds: [binaryId] }]),
      ).toThrow(RangeError);
    }
  });

  it("names the spec roles when it rejects an unknown one", () => {
    expect(() => setup([{ id: "visualiser@_x" }])).toThrow(
      /player, source, controller, metadata, artwork, visualizer, color/,
    );
  });

  it.each([
    ["a space", "_example display@v1"],
    ["a quote", '_example"display@v1'], // eslint-disable-line quotes
    ["a backslash", "_example\\display@v1"],
    ["a non-ASCII character", "_example_\u00e9cran@v1"],
    ["a control character", "_example\u007fdisplay@v1"],
    ["more than 64 bytes", `_${"a".repeat(61)}@v1`],
  ])("rejects a role id with %s", (_, id) => {
    expect(
      () => new SendspinCore({ url: "ws://h", applicationRoles: [{ id }] }),
    ).toThrow(/at most 64 bytes of ASCII 0x21-0x7e/);
  });

  it("accepts a role id of 64 bytes", () => {
    const id = `_${"a".repeat(60)}@v1`;
    expect(
      () => new SendspinCore({ url: "ws://h", applicationRoles: [{ id }] }),
    ).not.toThrow();
  });

  it("advertises roles after the built-in ones with their support objects", () => {
    const { route, sent } = track(
      setup([
        makeRole(DISPLAY_V2, { support: { width: 64 } }),
        makeRole(DISPLAY_V1),
      ]),
    );
    route("server/hello", { name: "Server" });

    const hello = sent("client/hello")[0][0].payload;
    expect(hello.supported_roles).toEqual([
      "player@v1",
      "controller@v1",
      "metadata@v1",
      DISPLAY_V2,
      DISPLAY_V1,
    ]);
    expect(hello[`${DISPLAY_V2}_support`]).toEqual({ width: 64 });
    expect(`${DISPLAY_V1}_support` in hello).toBe(false);
  });

  it("offers the roles from client/hello, also when an app changes a role id", () => {
    const role = makeRole(DISPLAY_V1);
    const { internals, sendControl } = setup([role]);
    role.id = DISPLAY_V2;
    internals.protocolHandler.sendClientHello();
    const offered = internals.transport.deps.supportedRoles();
    expect(offered).toEqual(
      sendControl.mock.calls[0][0].payload.supported_roles,
    );
    expect(offered).toContain(DISPLAY_V1);
    expect(offered).not.toContain(DISPLAY_V2);
  });

  it("advertises a custom version of a built-in role ahead of the built-in one", () => {
    const { route, sent } = track(
      setup([
        makeRole(DISPLAY_V1),
        makeRole(PLAYER_EXPERIMENTAL, {
          support: { codecs: ["x"] },
          binaryMessageIds: [4],
        }),
      ]),
    );
    route("server/hello", { name: "Server" });

    const hello = sent("client/hello")[0][0].payload;
    expect(hello.supported_roles).toEqual([
      PLAYER_EXPERIMENTAL,
      "player@v1",
      "controller@v1",
      "metadata@v1",
      DISPLAY_V1,
    ]);
    expect(hello[`${PLAYER_EXPERIMENTAL}_support`]).toEqual({ codecs: ["x"] });
    expect("player@v1_support" in hello).toBe(true);
  });
});

describe("application role activation", () => {
  it("activates a role before the client/state that carries its object", () => {
    let statesBeforeActivate = -1;
    const role = makeRole(DISPLAY_V1, {
      getState: () => ({ brightness: 3 }),
    });
    const t = track(setup([role]));
    syncClock(t.core);
    role.onActivate = vi.fn((session) => {
      role.session = session;
      statesBeforeActivate = t.sent("client/state").length;
    });
    t.route("server/hello", {
      name: "Server",
      [`${DISPLAY_V1}_support`]: { fonts: ["a"] },
    });
    t.activate([DISPLAY_V1]);

    expect(statesBeforeActivate).toBe(0);
    expect(role.session!.serverSupport).toEqual({ fonts: ["a"] });
    expect(t.sent("client/state")[0][0].payload._example_display).toEqual({
      brightness: 3,
    });
  });

  it("sends client/state after a version swap even when the state is unchanged", () => {
    const v1 = makeRole(DISPLAY_V1, { getState: () => ({ on: true }) });
    const v2 = makeRole(DISPLAY_V2, { getState: () => ({ on: true }) });
    const t = track(setup([v2, v1]));
    syncClock(t.core);
    t.activate([DISPLAY_V1]);
    t.sendControl.mockClear();

    t.activate([DISPLAY_V2]);

    expect(t.sent("client/state")).toHaveLength(1);
    expect(
      vi.mocked(v1.onDeactivate!).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(v2.onActivate!).mock.invocationCallOrder[0]);
  });

  it("stops serving the role once it is removed", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    t.activate([DISPLAY_V1]);

    t.activate([]);
    t.sendControl.mockClear();
    t.route("server/state", { _example_display: { text: "hi" } });
    role.session!.sendCommand({ command: "ping" });
    role.session!.sendBinaryMessage(200, Uint8Array.of(1));

    expect(role.onDeactivate).toHaveBeenCalledTimes(1);
    expect(role.onServerState).not.toHaveBeenCalled();
    expect(t.sendControl).not.toHaveBeenCalled();
    expect(t.sendBinary).not.toHaveBeenCalled();
  });

  it("ends an open client stream before deactivating a removed role", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    t.activate([DISPLAY_V1]);
    role.session!.startClientStream({ codec: "pcm" });
    expect(t.sendControl).toHaveBeenLastCalledWith(
      {
        type: "client-stream/start",
        payload: { _example_display: { codec: "pcm" } },
      },
      DISPLAY_V1,
    );

    t.activate([]);

    const end = t.sent("client-stream/end");
    expect(end).toEqual([
      [
        { type: "client-stream/end", payload: { roles: ["_example_display"] } },
        DISPLAY_V1,
      ],
    ]);
    expect(
      t.sendControl.mock.invocationCallOrder[
        t.sendControl.mock.calls.indexOf(end[0])
      ],
    ).toBeLessThan(vi.mocked(role.onDeactivate!).mock.invocationCallOrder[0]);
  });

  it("keeps roles active across a re-handshake and deactivates them on close", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    const info = { category: "long_term", serverId: "s", entry: {} };
    t.internals.transport.cb.onHandshakeComplete(info);
    t.activate([DISPLAY_V1]);

    t.internals.transport.cb.onHandshakeComplete(info);
    t.activate([DISPLAY_V1]);
    expect(role.onActivate).toHaveBeenCalledTimes(1);
    expect(role.onDeactivate).not.toHaveBeenCalled();

    t.internals.onTransportClose();
    expect(role.onDeactivate).toHaveBeenCalledTimes(1);
  });

  it("stops activating when a role disconnects from onActivate", () => {
    const first = makeRole(DISPLAY_V1, {
      onActivate: () => t.core.disconnect(),
    });
    const second = makeRole("_example_light@v1", { binaryMessageIds: [] });
    const t = track(setup([first, second]));

    t.activate([DISPLAY_V1, "_example_light@v1"]);

    expect(second.onActivate).not.toHaveBeenCalled();
    expect(t.sent("client/time")).toHaveLength(0);
  });

  it("still deactivates the other removed roles when one disconnects from onDeactivate", () => {
    const first = makeRole(DISPLAY_V1, {
      onDeactivate: () => t.core.disconnect(),
    });
    const second = makeRole("_example_light@v1", { binaryMessageIds: [] });
    const t = track(setup([first, second]));
    t.activate([DISPLAY_V1, "_example_light@v1"]);

    t.activate([]);

    expect(second.onDeactivate).toHaveBeenCalledTimes(1);
  });

  it("skips the new version when the old one disconnects from onDeactivate", () => {
    const v1 = makeRole(DISPLAY_V1, {
      onDeactivate: () => t.core.disconnect(),
    });
    const v2 = makeRole(DISPLAY_V2);
    const t = track(setup([v2, v1]));
    t.activate([DISPLAY_V1]);

    t.activate([DISPLAY_V2]);

    expect(v2.onActivate).not.toHaveBeenCalled();
  });

  it("finishes activation when a role callback throws", () => {
    const broken = makeRole(DISPLAY_V1, {
      onActivate: () => {
        throw new Error("boom");
      },
      getState: () => {
        throw new Error("boom");
      },
    });
    const other = makeRole("_example_light@v1", { binaryMessageIds: [] });
    const t = track(setup([broken, other]));
    syncClock(t.core);
    vi.spyOn(console, "error").mockImplementation(() => {});

    t.activate([DISPLAY_V1, "_example_light@v1"]);

    expect(other.onActivate).toHaveBeenCalledTimes(1);
    expect(t.sent("client/time")).toHaveLength(1);
    const state = t.sent("client/state")[0][0].payload;
    expect("_example_display" in state).toBe(false);
  });
});

describe("application role messages", () => {
  it("routes server/state, server/command and stream/start objects by family name", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    t.activate([DISPLAY_V1]);

    t.route("server/state", { _example_display: { text: "hi" }, _other: {} });
    t.route("server/command", { _example_display: { command: "blink" } });
    t.route("stream/start", {
      server_transmitted: 10,
      _example_display: { fps: 30 },
    });
    t.route("stream/start", {
      server_transmitted: 20,
      _example_display: { fps: 60 },
    });

    expect(role.onServerState).toHaveBeenCalledExactlyOnceWith({ text: "hi" });
    expect(role.onServerCommand).toHaveBeenCalledExactlyOnceWith({
      command: "blink",
    });
    expect(vi.mocked(role.onStreamStart!).mock.calls).toEqual([
      [{ fps: 30 }, false, 10],
      [{ fps: 60 }, true, 20],
    ]);
  });

  it("clears and ends the role's stream only as stream/clear and stream/end target it", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    t.activate([DISPLAY_V1]);
    t.route("stream/start", { server_transmitted: 0, _example_display: {} });

    t.route("stream/clear", { server_transmitted: 1 });
    expect(role.onStreamClear).not.toHaveBeenCalled();
    t.route("stream/clear", {
      server_transmitted: 2,
      roles: ["_example_display"],
    });
    expect(role.onStreamClear).toHaveBeenCalledExactlyOnceWith(2, undefined);

    t.route("stream/end", { roles: ["player"] });
    expect(role.onStreamEnd).not.toHaveBeenCalled();
    t.route("stream/end", {});
    t.route("stream/end", {});
    expect(role.onStreamEnd).toHaveBeenCalledTimes(1);
  });

  it("passes from_timestamp of a stream/clear to the role", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    t.activate([DISPLAY_V1]);
    t.route("stream/start", { server_transmitted: 0, _example_display: {} });

    t.route("stream/clear", {
      server_transmitted: 1,
      roles: ["_example_display"],
      from_timestamp: 5000,
    });
    expect(role.onStreamClear).toHaveBeenCalledExactlyOnceWith(1, 5000);
  });

  it("routes binary IDs to the active role that claims them", () => {
    const display = makeRole(DISPLAY_V1, { binaryMessageIds: [200] });
    const light = makeRole("_example_light@v1", { binaryMessageIds: [201] });
    const t = track(setup([display, light]));
    const playerBinary = vi.spyOn(t.core, "handleBinaryMessage");
    t.activate([DISPLAY_V1, "_example_light@v1", "player@v1"]);

    t.deliverBinary([200, 7, 8], 1234);
    t.deliverBinary([4, ...new Array(12).fill(0)]);
    t.activate(["_example_light@v1"]);
    t.deliverBinary([200, 9]);

    expect(display.onBinaryMessage).toHaveBeenCalledExactlyOnceWith(
      200,
      Uint8Array.of(7, 8),
      1234,
    );
    expect(light.onBinaryMessage).not.toHaveBeenCalled();
    expect(playerBinary).toHaveBeenCalledTimes(1);
  });

  it("hands player messages to a custom player version that replaces player@v1", () => {
    const role = makeRole(PLAYER_EXPERIMENTAL, { binaryMessageIds: [4] });
    const t = track(setup([role]));
    const playerBinary = vi.spyOn(t.core, "handleBinaryMessage");
    const stateManager = t.internals.stateManager;
    t.activate(["player@v1"]);
    t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });

    t.activate([PLAYER_EXPERIMENTAL]);
    expect(stateManager.currentStreamFormat).toBeNull();

    t.route("stream/start", { server_transmitted: 10, player: PCM_STREAM });
    const chunk = [4, ...new Array(12).fill(1)];
    t.deliverBinary(chunk, 1234);
    t.route("stream/clear", { server_transmitted: 20 });
    t.route("server/command", { player: { command: "volume", volume: 5 } });

    expect(role.onStreamStart).toHaveBeenCalledExactlyOnceWith(
      PCM_STREAM,
      false,
      10,
    );
    expect(role.onBinaryMessage).toHaveBeenCalledExactlyOnceWith(
      4,
      Uint8Array.from(chunk.slice(1)),
      1234,
    );
    expect(role.onStreamClear).toHaveBeenCalledExactlyOnceWith(20, undefined);
    expect(role.onServerCommand).toHaveBeenCalledExactlyOnceWith({
      command: "volume",
      volume: 5,
    });
    expect(stateManager.currentStreamFormat).toBeNull();
    expect(stateManager.volume).not.toBe(5);
    expect(playerBinary).not.toHaveBeenCalled();
  });

  it("sends commands and binary messages under the role", () => {
    const role = makeRole(DISPLAY_V1);
    const t = track(setup([role]));
    t.activate([DISPLAY_V1]);

    role.session!.sendCommand({ command: "ping" });
    role.session!.sendBinaryMessage(200, Uint8Array.of(1, 2));

    expect(t.sendControl).toHaveBeenLastCalledWith(
      {
        type: "client/command",
        payload: { _example_display: { command: "ping" } },
      },
      DISPLAY_V1,
    );
    expect(t.sendBinary).toHaveBeenCalledExactlyOnceWith(
      200,
      Uint8Array.of(1, 2),
      DISPLAY_V1,
    );
    expect(() =>
      role.session!.sendBinaryMessage(201, Uint8Array.of(1)),
    ).toThrow();
  });
});

describe("custom versions of spec roles the SDK does not implement", () => {
  const VISUALIZER = "visualizer@_x";
  const SOURCE = "source@_x";

  it("runs a visualizer stream from activation to removal", () => {
    const state = { types: ["loudness"], rate_max: 30 };
    const role = makeRole(VISUALIZER, {
      binaryMessageIds: [16, 17],
      getState: () => state,
    });
    const t = track(setup([role]));
    syncClock(t.core);
    t.route("server/hello", { name: "Server" });
    t.activate([VISUALIZER]);
    expect(t.sent("client/state")[0][0].payload.visualizer).toEqual(state);

    t.route("stream/start", { server_transmitted: 10, visualizer: state });
    const frame = [0, 0, 0, 0, 0, 0, 0, 9, 255, 255];
    t.deliverBinary([16, ...frame], 1234);
    t.route("stream/clear", { server_transmitted: 20, from_timestamp: 5 });
    t.route("stream/clear", { server_transmitted: 30, roles: ["player"] });
    t.route("stream/end", { roles: ["visualizer"] });
    t.activate([]);
    t.deliverBinary([16, ...frame]);

    expect(role.onStreamStart).toHaveBeenCalledExactlyOnceWith(
      state,
      false,
      10,
    );
    expect(role.onBinaryMessage).toHaveBeenCalledExactlyOnceWith(
      16,
      Uint8Array.from(frame),
      1234,
    );
    expect(role.onStreamClear).toHaveBeenCalledExactlyOnceWith(20, 5);
    expect(role.onStreamEnd).toHaveBeenCalledOnce();
    expect(role.onDeactivate).toHaveBeenCalledOnce();
  });

  it("gives a visualizer no stream without 'playback' and ends one that loses it", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const role = makeRole(VISUALIZER, { binaryMessageIds: [16] });
    const t = track(setup([role]));
    t.activate([VISUALIZER], []);
    t.route("stream/start", { server_transmitted: 0, visualizer: {} });
    t.deliverBinary([16, 1]);
    expect(role.onStreamStart).not.toHaveBeenCalled();
    expect(role.onBinaryMessage).not.toHaveBeenCalled();

    t.activate([VISUALIZER]);
    t.route("stream/start", { server_transmitted: 0, visualizer: {} });
    t.activate([VISUALIZER], []);
    expect(role.onStreamEnd).toHaveBeenCalledOnce();
  });

  it("keeps an artwork stream without 'playback' and through a stream/clear for all roles", () => {
    const role = makeRole("artwork@_x", { binaryMessageIds: [8] });
    const t = track(setup([role]));
    t.activate(["artwork@_x"]);
    t.route("stream/start", { server_transmitted: 0, artwork: {} });

    t.route("stream/clear", { server_transmitted: 1 });
    t.activate(["artwork@_x"], []);
    t.deliverBinary([8, 2]);

    expect(role.onStreamClear).not.toHaveBeenCalled();
    expect(role.onStreamEnd).not.toHaveBeenCalled();
    expect(role.onBinaryMessage).toHaveBeenCalledOnce();
  });

  it("routes server/state to a color version", () => {
    const role = makeRole("color@_x", { binaryMessageIds: [] });
    const t = track(setup([role]));
    t.activate(["color@_x"], []);

    t.route("server/state", { color: { primary: [1, 2, 3] } });

    expect(role.onServerState).toHaveBeenCalledExactlyOnceWith({
      primary: [1, 2, 3],
    });
  });

  it("holds the first client/state of a source until the clock syncs", () => {
    const role = makeRole(SOURCE, {
      binaryMessageIds: [12],
      getState: () => ({ signal: "present" }),
    });
    const t = track(setup([role]));
    t.activate([SOURCE]);
    expect(t.sent("client/state")).toHaveLength(0);

    syncClock(t.core);
    role.session!.sendState();
    expect(t.sent("client/state")[0][0].payload.source).toEqual({
      signal: "present",
    });
  });

  it("ends a source stream when the server drops 'playback'", () => {
    const role = makeRole(SOURCE, {
      binaryMessageIds: [12],
      onStreamEnd: vi.fn(() => role.session!.endClientStream()),
    });
    const t = track(setup([role]));
    t.activate([SOURCE]);
    t.route("server/command", { source: { command: "start" } });
    role.session!.startClientStream({ codec: "pcm" });
    role.session!.sendBinaryMessage(12, Uint8Array.of(1));
    expect(t.sendBinary).toHaveBeenCalledOnce();

    t.activate([SOURCE], []);
    expect(t.sent("client-stream/end")).toEqual([
      [{ type: "client-stream/end", payload: { roles: ["source"] } }, SOURCE],
    ]);
    expect(role.onStreamEnd).toHaveBeenCalledOnce();
    expect(role.onDeactivate).not.toHaveBeenCalled();

    t.route("server/command", { source: { command: "start" } });
    t.route("server/command", { source: { command: "stop" } });
    role.session!.startClientStream({ codec: "pcm" });
    role.session!.sendBinaryMessage(12, Uint8Array.of(1));
    expect(vi.mocked(role.onServerCommand!).mock.calls).toEqual([
      [{ command: "start" }],
      [{ command: "stop" }],
    ]);
    expect(t.sent("client-stream/start")).toHaveLength(1);
    expect(t.sendBinary).toHaveBeenCalledOnce();

    t.activate([SOURCE]);
    role.session!.sendBinaryMessage(12, Uint8Array.of(1));
    expect(t.sendBinary).toHaveBeenCalledOnce();
    t.route("server/command", { source: { command: "start" } });
    role.session!.startClientStream({ codec: "pcm" });
    role.session!.sendBinaryMessage(12, Uint8Array.of(1));
    expect(t.sendBinary).toHaveBeenCalledTimes(2);
  });

  it("lets an application-specific role stream to the server without 'playback'", () => {
    const role = makeRole("_example_mic@v1");
    const t = track(setup([role]));
    t.activate(["_example_mic@v1"], []);

    role.session!.startClientStream({});
    role.session!.sendBinaryMessage(200, Uint8Array.of(1));

    expect(t.sent("client-stream/start")).toHaveLength(1);
    expect(t.sendBinary).toHaveBeenCalledOnce();
  });

  it("blocks source audio sent from another role's onStreamEnd when 'playback' is dropped", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const source = makeRole(SOURCE, { binaryMessageIds: [12] });
    const player = makeRole(PLAYER_EXPERIMENTAL, {
      binaryMessageIds: [4],
      onStreamEnd: vi.fn(() =>
        source.session!.sendBinaryMessage(12, Uint8Array.of(1)),
      ),
    });
    const t = track(setup([player, source]));
    t.activate([PLAYER_EXPERIMENTAL, SOURCE]);
    t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });
    source.session!.startClientStream({ codec: "pcm" });

    t.activate([PLAYER_EXPERIMENTAL, SOURCE], []);

    expect(player.onStreamEnd).toHaveBeenCalledOnce();
    expect(t.sendBinary).not.toHaveBeenCalled();
    expect(t.sent("client-stream/end")).toHaveLength(1);
  });

  it("tells a source with a pending start that 'playback' was dropped", () => {
    const role = makeRole(SOURCE, { binaryMessageIds: [12] });
    const t = track(setup([role]));
    t.activate([SOURCE]);
    t.route("server/command", { source: { command: "start" } });

    t.activate([SOURCE], []);

    expect(role.onStreamEnd).toHaveBeenCalledOnce();
    expect(t.sent("client-stream/end")).toHaveLength(0);
  });
});

describe("connection without the playback activity", () => {
  const chunk = [4, ...new Array(12).fill(1)];

  it.each([[[]], [["pairing"]]])(
    "ignores player stream/start and audio with activities %j",
    (activities: string[]) => {
      const t = track(setup([]));
      const playerBinary = vi.spyOn(t.core, "handleBinaryMessage");
      t.route("server/activate", {
        activities,
        active_roles: ["player@v1"],
        ...(activities.length > 0 && { pairing: { method: "pairing_psk" } }),
      });

      t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });
      t.deliverBinary(chunk);

      expect(t.internals.stateManager.currentStreamFormat).toBeNull();
      expect(playerBinary).not.toHaveBeenCalled();
    },
  );

  it("does the same for a custom player version", () => {
    const role = makeRole(PLAYER_EXPERIMENTAL, { binaryMessageIds: [4] });
    const t = track(setup([role]));
    t.activate([PLAYER_EXPERIMENTAL], []);

    t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });
    t.deliverBinary(chunk);

    expect(role.onStreamStart).not.toHaveBeenCalled();
    expect(role.onBinaryMessage).not.toHaveBeenCalled();
  });

  it("keeps the connection open on an invalid player object", () => {
    const t = track(setup([]));
    const close = vi.spyOn(t.internals.transport, "close");
    t.activate(["player@v1"], []);

    t.route("stream/start", {
      server_transmitted: 0,
      player: { codec: 7, sample_rate: -1, channels: "two" },
    });

    expect(close).not.toHaveBeenCalled();
  });

  it("keeps playback after a refused activation", () => {
    const t = track(setup([]));
    t.activate(["player@v1"]);

    t.internals.transport.cb.onActivateRefused(["player@v1"]);
    t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });

    expect(t.internals.stateManager.currentStreamFormat).toEqual(PCM_STREAM);
  });

  it("ends the player stream after removing the roles the same activation removes", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const display = makeRole(DISPLAY_V1);
    const player = makeRole(PLAYER_EXPERIMENTAL, {
      binaryMessageIds: [4],
      onStreamEnd: vi.fn(() => display.session!.sendCommand({ x: 1 })),
    });
    const t = track(setup([player, display]));
    t.activate([PLAYER_EXPERIMENTAL, DISPLAY_V1]);
    t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });

    t.activate([PLAYER_EXPERIMENTAL], []);

    expect(player.onStreamEnd).toHaveBeenCalledOnce();
    expect(t.sent("client/command")).toEqual([]);
  });

  it("ends the player stream when playback is dropped, so the next one starts fresh", () => {
    const role = makeRole(PLAYER_EXPERIMENTAL, { binaryMessageIds: [4] });
    const t = track(setup([role]));
    t.activate([PLAYER_EXPERIMENTAL]);
    t.route("stream/start", { server_transmitted: 0, player: PCM_STREAM });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    t.activate([PLAYER_EXPERIMENTAL], []);
    expect(role.onStreamEnd).toHaveBeenCalledOnce();

    t.activate([PLAYER_EXPERIMENTAL]);
    t.route("stream/start", { server_transmitted: 10, player: PCM_STREAM });
    expect(role.onStreamStart).toHaveBeenLastCalledWith(PCM_STREAM, false, 10);
    expect(role.onDeactivate).not.toHaveBeenCalled();
  });
});

describe("SendspinPlayer application roles config", () => {
  it("reaches the advertised roles", () => {
    const storage: SendspinStorage = {
      getItem: () => null,
      setItem: () => {},
    };
    const player = new SendspinPlayer({
      webSocket: {} as never,
      storage,
      applicationRoles: [{ id: DISPLAY_V1 }],
    });
    const core = (
      player as unknown as {
        core: {
          transport: { sendControl(msg: object): void };
          protocolHandler: { sendClientHello(): void };
        };
      }
    ).core;
    const send = vi
      .spyOn(core.transport, "sendControl")
      .mockImplementation(() => {});

    core.protocolHandler.sendClientHello();

    expect(
      (send.mock.calls[0][0] as { payload: { supported_roles: string[] } })
        .payload.supported_roles,
    ).toContain(DISPLAY_V1);
  });
});
