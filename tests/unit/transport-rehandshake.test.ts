import { describe, it, expect, vi } from "vitest";
import {
  harness,
  completeHandshake,
  completeHandshakeWithPsk,
  fakeWsSend,
  noise1Payload,
} from "./transport-harness";
import { SUITES } from "../../src/core/noise/suites";
import { HandshakeState, MSG1, MSG2 } from "../../src/core/noise/handshake";
import { NoiseSession } from "../../src/core/noise/session";
import {
  base64urlEncode,
  base64urlDecode,
} from "../../src/core/noise/base64url";

const utf8 = new TextEncoder();
const concat = (a: Uint8Array, b: Uint8Array) => {
  const output = new Uint8Array(a.length + b.length);
  output.set(a);
  output.set(b, a.length);
  return output;
};

function sendRehandshake1(
  h: ReturnType<typeof harness>,
  session: NoiseSession,
  message1: Uint8Array,
): void {
  const frame = concat(
    Uint8Array.of(0),
    utf8.encode(
      JSON.stringify({
        type: "noise/handshake",
        payload: { data: base64urlEncode(message1) },
      }),
    ),
  );
  h.transport.handleRaw({
    data: session.encrypt(frame).buffer,
  } as MessageEvent);
}

function setupRehandshake(
  beforeRehandshake?: (
    h: ReturnType<typeof harness>,
    session: NoiseSession,
  ) => void,
  toPairingPsk = false,
  h = harness(),
  initial = completeHandshake(h),
) {
  const { serverSession, serverId, server, clientId, priorHash } = initial;
  beforeRehandshake?.(h, serverSession);
  const newPsk = toPairingPsk
    ? h.store.getOrCreatePairingPsk()
    : new Uint8Array(32).fill(77);
  if (!toPairingPsk) h.store.addLongTerm(newPsk, serverId);

  const initiator = new HandshakeState({
    suite: SUITES.chacha,
    role: "initiator",
    prologue: priorHash,
    s: server,
    rs: base64urlDecode(clientId),
    psk: newPsk,
  });
  sendRehandshake1(
    h,
    serverSession,
    initiator.writeMessage(
      MSG1,
      noise1Payload(newPsk, toPairingPsk ? "pr" : "lt"),
    ),
  );

  const outgoing = fakeWsSend(h).binary;
  const message2Frame = serverSession.decrypt(outgoing[outgoing.length - 1]);
  const message2 = base64urlDecode(
    JSON.parse(new TextDecoder().decode(message2Frame.subarray(1))).payload
      .data,
  );
  initiator.readMessage(MSG2, message2);
  return {
    h,
    newServerSession: new NoiseSession("initiator", initiator.split()),
  };
}

function deliverActivate(
  h: ReturnType<typeof harness>,
  session: NoiseSession,
  activities: string[],
  activeRoles: string[] | undefined,
  pairMethod?: string,
): void {
  const frame = concat(
    Uint8Array.of(0),
    utf8.encode(
      JSON.stringify({
        type: "server/activate",
        payload: {
          activities,
          active_roles: activeRoles,
          pairing: pairMethod ? { method: pairMethod } : undefined,
        },
      }),
    ),
  );
  h.transport.handleRaw({
    data: session.encrypt(frame).buffer,
  } as MessageEvent);
}

describe("transport re-handshake", () => {
  it("closes when message 1 selects a PSK held under another category", () => {
    const h = harness();
    const { serverSession, serverId, server, clientId, priorHash } =
      completeHandshake(h);
    const lt = new Uint8Array(32).fill(77);
    h.store.addLongTerm(lt, serverId);
    const initiator = new HandshakeState({
      suite: SUITES.chacha,
      role: "initiator",
      prologue: priorHash,
      s: server,
      rs: base64urlDecode(clientId),
      psk: lt,
    });
    sendRehandshake1(
      h,
      serverSession,
      initiator.writeMessage(MSG1, noise1Payload(lt, "pr")),
    );

    expect(h.ws.disconnected).toBe(true);
  });

  it("closes when message 1 fails to decrypt", () => {
    const h = harness();
    const { serverSession } = completeHandshake(h);
    sendRehandshake1(h, serverSession, new Uint8Array(64).fill(9));

    expect(h.ws.disconnected).toBe(true);
  });

  it("keeps the connection when the handshake callback throws", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { h } = setupRehandshake((h) =>
      h.cb.onHandshakeComplete.mockImplementation(() => {
        throw new Error("app callback");
      }),
    );

    expect(h.ws.disconnected).toBe(false);
    expect(h.transport.handshakeInfo?.category).toBe("long_term");
    warn.mockRestore();
  });

  it("keeps active_roles from before the re-handshake when the next activate omits them", () => {
    const { h, newServerSession } = setupRehandshake((h, session) =>
      deliverActivate(h, session, ["playback"], ["player@v1"]),
    );

    deliverActivate(h, newServerSession, ["playback"], undefined);

    expect(h.ws.disconnected).toBe(false);
    expect(h.cb.onControlMessage).toHaveBeenLastCalledWith(
      {
        type: "server/activate",
        payload: { activities: ["playback"], active_roles: ["player@v1"] },
      },
      expect.any(Number),
    );
  });

  it("retains a queued command when playback restores the controller role", () => {
    const { h, newServerSession } = setupRehandshake();
    expect(h.transport.handshakeInfo?.category).toBe("long_term");

    const before = fakeWsSend(h).binary.length;
    h.transport.sendControl({
      type: "client/time",
      payload: { client_transmitted: 1 },
    });
    h.transport.sendControl({
      type: "client/state",
      payload: { available: true, player: { volume: 10 } },
    });
    h.transport.sendControl(
      {
        type: "client/command",
        payload: { controller: { command: "play" } },
      },
      "controller@v1",
    );
    h.transport.sendControl({
      type: "pair/abort",
      payload: { reason: "user_cancelled" },
    });
    expect(fakeWsSend(h).binary.length).toBe(before);

    h.transport.sendControl({ type: "client/hello", payload: { name: "Cli" } });
    expect(fakeWsSend(h).binary.length).toBe(before + 1);
    const hello = newServerSession.decrypt(fakeWsSend(h).binary[before]);
    expect(JSON.parse(new TextDecoder().decode(hello.subarray(1))).type).toBe(
      "client/hello",
    );

    deliverActivate(
      h,
      newServerSession,
      ["playback"],
      ["player@v1", "controller@v1"],
    );
    expect(fakeWsSend(h).binary.length).toBe(before + 2);
    const command = newServerSession.decrypt(fakeWsSend(h).binary.at(-1)!);
    expect(JSON.parse(new TextDecoder().decode(command.subarray(1))).type).toBe(
      "client/command",
    );
  });

  it("drops a queued command when the controller role stays inactive", () => {
    const { h, newServerSession } = setupRehandshake();
    const before = fakeWsSend(h).binary.length;
    h.transport.sendControl(
      {
        type: "client/command",
        payload: { controller: { command: "play" } },
      },
      "controller@v1",
    );
    h.transport.sendControl({ type: "client/hello", payload: { name: "Cli" } });

    deliverActivate(h, newServerSession, ["playback"], ["player@v1"]);

    expect(fakeWsSend(h).binary.length).toBe(before + 1);
  });

  it("retains a queued command when a pairing activation keeps the controller role", () => {
    const { h, newServerSession } = setupRehandshake(undefined, true);
    const before = fakeWsSend(h).binary.length;
    h.transport.sendControl(
      {
        type: "client/command",
        payload: { controller: { command: "play" } },
      },
      "controller@v1",
    );

    deliverActivate(
      h,
      newServerSession,
      ["playback", "pairing"],
      ["controller@v1"],
      "pairing_psk",
    );

    expect(fakeWsSend(h).binary.length).toBe(before + 1);
    const command = newServerSession.decrypt(fakeWsSend(h).binary.at(-1)!);
    expect(JSON.parse(new TextDecoder().decode(command.subarray(1))).type).toBe(
      "client/command",
    );
  });

  it("drops queued traffic when a pairing activation leaves no role active", () => {
    const { h, newServerSession } = setupRehandshake(undefined, true);
    const before = fakeWsSend(h).binary.length;
    h.transport.sendControl({
      type: "client/state",
      payload: { available: true },
    });
    h.transport.sendControl(
      {
        type: "client/command",
        payload: { controller: { command: "play" } },
      },
      "controller@v1",
    );
    h.transport.sendControl({ type: "client/hello", payload: { name: "Cli" } });
    expect(fakeWsSend(h).binary.length).toBe(before + 1);

    deliverActivate(h, newServerSession, ["pairing"], [], "pairing_psk");

    expect(fakeWsSend(h).binary.length).toBe(before + 1);
  });

  it("replays held application role messages only for the exact role version still active", () => {
    const { h, newServerSession } = setupRehandshake();
    const before = fakeWsSend(h).binary.length;
    const chunk = Buffer.from([1, 2, 3]);
    h.transport.sendBinary(200, chunk, "_example_display@v1");
    chunk.fill(0);
    h.transport.sendControl(
      { type: "client/command", payload: { _example_display: {} } },
      "_example_display@v2",
    );

    deliverActivate(h, newServerSession, ["playback"], ["_example_display@v1"]);

    expect(fakeWsSend(h).binary.length).toBe(before + 1);
    const replayed = newServerSession.decrypt(fakeWsSend(h).binary.at(-1)!);
    expect(Array.from(replayed)).toEqual([200, 1, 2, 3]);
  });

  it("replays a held client-stream/end of a removed role before the activation is applied", () => {
    const { h, newServerSession } = setupRehandshake();
    const before = fakeWsSend(h).binary.length;
    const end = {
      type: "client-stream/end",
      payload: { roles: ["_example_mic"] },
    };
    const start = {
      type: "client-stream/start",
      payload: { _example_mic: {} },
    };
    h.transport.sendControl(end, "_example_mic@v1");
    h.cb.onControlMessage.mockImplementation(() =>
      h.transport.sendControl(start, "_example_mic@v2"),
    );

    deliverActivate(h, newServerSession, ["playback"], ["_example_mic@v2"]);

    const sent = fakeWsSend(h)
      .binary.slice(before)
      .map((frame) =>
        JSON.parse(
          new TextDecoder().decode(newServerSession.decrypt(frame).subarray(1)),
        ),
      );
    expect(sent).toEqual([end, start]);
  });

  it.each([
    ["drops held source audio when the activation drops 'playback'", [], 3],
    ["replays held source audio while 'playback' stays", ["playback"], 5],
  ])("%s", (_, activities, count) => {
    const { h, newServerSession } = setupRehandshake();
    const before = fakeWsSend(h).binary.length;
    const roles = ["source@_x", "_example_mic@v1"];
    h.transport.sendControl(
      { type: "client-stream/start", payload: { source: {} } },
      roles[0],
    );
    h.transport.sendBinary(12, Uint8Array.of(1), roles[0]);
    h.transport.sendControl({ type: "client/command", payload: {} }, roles[0]);
    h.transport.sendControl(
      { type: "client-stream/end", payload: { roles: ["source"] } },
      roles[0],
    );
    h.transport.sendBinary(200, Uint8Array.of(1), roles[1]);

    deliverActivate(h, newServerSession, activities, roles);

    const sent = fakeWsSend(h)
      .binary.slice(before)
      .map((frame) => newServerSession.decrypt(frame));
    expect(sent).toHaveLength(count);
    const text = sent.map((bytes) => new TextDecoder().decode(bytes));
    expect(text.at(-3)).toContain("client/command");
    expect(text.at(-2)).toContain("client-stream/end");
    expect(sent.at(-1)![0]).toBe(200);
  });

  it("ends the hold and hands a refused pairing activation to onActivateRefused", () => {
    const { h, newServerSession } = setupRehandshake(undefined, true);
    h.cb.onActivateRefused.mockImplementation(() =>
      h.transport.sendControl({
        type: "pair/abort",
        payload: { reason: "method_not_supported" },
      }),
    );
    const before = fakeWsSend(h).binary.length;
    const forwarded = h.cb.onControlMessage.mock.calls.length;

    deliverActivate(
      h,
      newServerSession,
      ["pairing"],
      [],
      "static_pairing_code",
    );

    expect(h.cb.onActivateRefused).toHaveBeenCalledOnce();
    expect(h.cb.onControlMessage).toHaveBeenCalledTimes(forwarded);
    expect(fakeWsSend(h).binary.length).toBe(before + 1);
    expect(h.ws.disconnected).toBe(false);
  });

  it("keeps the active_roles and queued commands across a refused pairing activation", () => {
    const { h, newServerSession } = setupRehandshake(
      (h, session) =>
        deliverActivate(h, session, ["playback"], ["controller@v1"]),
      true,
    );
    const before = fakeWsSend(h).binary.length;
    h.transport.sendControl(
      {
        type: "client/command",
        payload: { controller: { command: "play" } },
      },
      "controller@v1",
    );

    deliverActivate(
      h,
      newServerSession,
      ["pairing"],
      ["player@v1"],
      "static_pairing_code",
    );
    expect(fakeWsSend(h).binary.length).toBe(before + 1);

    deliverActivate(h, newServerSession, ["pairing"], undefined, "pairing_psk");
    expect(h.cb.onControlMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ active_roles: ["controller@v1"] }),
      }),
      expect.any(Number),
    );
  });

  it("sends held source audio before a client-stream/end from an activation callback", () => {
    const { h, newServerSession } = setupRehandshake();
    const before = fakeWsSend(h).binary.length;
    h.transport.sendBinary(12, Uint8Array.of(1), "source@_x");
    h.cb.onControlMessage.mockImplementation(() =>
      h.transport.sendControl(
        { type: "client-stream/end", payload: { roles: ["source"] } },
        "source@_x",
      ),
    );

    deliverActivate(h, newServerSession, ["playback"], ["source@_x"]);

    const types = fakeWsSend(h)
      .binary.slice(before)
      .map((frame) => newServerSession.decrypt(frame)[0]);
    expect(types).toEqual([12, 0]);
  });

  it("replays held source audio across a refused pairing activation", () => {
    const { h, newServerSession } = setupRehandshake(
      (h, session) => deliverActivate(h, session, ["playback"], ["source@_x"]),
      true,
    );
    const before = fakeWsSend(h).binary.length;
    h.transport.sendBinary(12, Uint8Array.of(1), "source@_x");

    deliverActivate(
      h,
      newServerSession,
      ["pairing"],
      ["source@_x"],
      "static_pairing_code",
    );

    expect(fakeWsSend(h).binary.length).toBe(before + 1);
  });

  it("drops the roles and queued commands the new PSK no longer allows on a refused activation", () => {
    const h = harness(false);
    const { newServerSession } = setupRehandshake(
      (h, session) =>
        deliverActivate(h, session, ["playback"], ["controller@v1"]),
      true,
      h,
      completeHandshakeWithPsk(h, new Uint8Array(32).fill(31)),
    );
    h.transport.sendControl(
      {
        type: "client/command",
        payload: { controller: { command: "play" } },
      },
      "controller@v1",
    );
    const before = fakeWsSend(h).binary.length;

    deliverActivate(
      h,
      newServerSession,
      ["pairing"],
      undefined,
      "static_pairing_code",
    );

    expect(h.cb.onActivateRefused).toHaveBeenCalledWith([]);
    expect(fakeWsSend(h).binary.length).toBe(before);
  });
});
