/**
 * Integration test for SendspinCore's encryption wiring: the client/init frame
 * on open, the Noise handshake driven through the adopt path, and the public
 * identity/pairing API. A minimal server-side initiator (built from the noise
 * primitives) completes the KKpsk2 handshake against the core's transport.
 */

import { describe, it, expect } from "vitest";
import { SendspinCore } from "../../src/core/core";
import { SUITES } from "../../src/core/noise/suites";
import { HandshakeState, MSG1, MSG2 } from "../../src/core/noise/handshake";
import { NoiseSession } from "../../src/core/noise/session";
import {
  base64urlEncode,
  base64urlDecode,
} from "../../src/core/noise/base64url";
import {
  SENTINEL_PSK,
  SENTINEL_PSK_ID,
  pskId,
} from "../../src/core/noise/constants";
import type { SendspinStorage } from "../../src/types";

const utf8 = new TextEncoder();
const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
};
const abuf = (u8: Uint8Array): ArrayBuffer => u8.slice().buffer;

class MockWS {
  static OPEN = 1;
  readyState = 1;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: Array<string | Uint8Array> = [];
  send(d: string | Uint8Array): void {
    this.sent.push(d);
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

function memStorage(): SendspinStorage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
  };
}

function inject(ws: MockWS, data: string | ArrayBuffer): void {
  ws.onmessage?.({ data } as MessageEvent);
}

/** Encrypt a control message server->client and deliver it as a binary frame. */
function serverSend(ws: MockWS, session: NoiseSession, obj: object): void {
  const pt = concat(Uint8Array.of(0), utf8.encode(JSON.stringify(obj)));
  inject(ws, abuf(session.encrypt(pt)));
}

/** Decrypt every binary frame the client sent, in order, returning the types. */
function clientControlTypes(ws: MockWS, session: NoiseSession): string[] {
  const types: string[] = [];
  for (const f of ws.sent) {
    if (f instanceof Uint8Array) {
      const pt = session.decrypt(f).subarray(1);
      types.push(JSON.parse(new TextDecoder().decode(pt)).type);
    }
  }
  return types;
}

/** Drive the server side (initiator) of KKpsk2 to transport mode. */
function completeHandshake(
  ws: MockWS,
  server = SUITES.chacha.generateKeypair(),
): {
  serverSession: NoiseSession;
  serverId: string;
  server: ReturnType<typeof SUITES.chacha.generateKeypair>;
  clientId: string;
  priorHash: Uint8Array;
} {
  const clientInitStr = ws.sent[0] as string;
  const clientId = JSON.parse(clientInitStr).payload.client_id as string;

  const serverId = base64urlEncode(server.publicKey);
  const serverInitStr = JSON.stringify({
    type: "server/init",
    payload: { server_id: serverId, version: 1 },
  });
  inject(ws, serverInitStr);

  const prologue = concat(
    utf8.encode(clientInitStr),
    utf8.encode(serverInitStr),
  );
  const ini = new HandshakeState({
    suite: SUITES.chacha,
    role: "initiator",
    prologue,
    s: server,
    rs: base64urlDecode(clientId),
    psk: SENTINEL_PSK,
  });
  const m1 = ini.writeMessage(
    MSG1,
    utf8.encode(
      JSON.stringify({ psk_id: SENTINEL_PSK_ID, psk_category: "sn" }),
    ),
  );
  inject(
    ws,
    JSON.stringify({
      type: "noise/handshake",
      payload: { data: base64urlEncode(m1) },
    }),
  );

  const m2str = ws.sent[ws.sent.length - 1] as string;
  ini.readMessage(MSG2, base64urlDecode(JSON.parse(m2str).payload.data));
  return {
    serverSession: new NoiseSession("initiator", ini.split()),
    serverId,
    server,
    clientId,
    priorHash: ini.handshakeHash,
  };
}

/**
 * Run one in-band re-handshake to `psk`: deliver msg 1 under `prev` keys, read
 * the client's msg 2 (also under `prev`), and return the post-swap session.
 * Callers must first decrypt any client frames sent under `prev` so its recv
 * nonce stays aligned with the msg 2 that follows.
 */
function rehandshakeTo(
  ws: MockWS,
  prev: NoiseSession,
  prevHash: Uint8Array,
  server: ReturnType<typeof SUITES.chacha.generateKeypair>,
  clientId: string,
  psk: Uint8Array,
  category: string,
): { session: NoiseSession; hash: Uint8Array } {
  const ini = new HandshakeState({
    suite: SUITES.chacha,
    role: "initiator",
    prologue: prevHash,
    s: server,
    rs: base64urlDecode(clientId),
    psk,
  });
  const rm1 = ini.writeMessage(
    MSG1,
    utf8.encode(JSON.stringify({ psk_id: pskId(psk), psk_category: category })),
  );
  serverSend(ws, prev, {
    type: "noise/handshake",
    payload: { data: base64urlEncode(rm1) },
  });
  const rm2Frame = prev.decrypt(ws.sent[ws.sent.length - 1] as Uint8Array);
  const rm2 = base64urlDecode(
    JSON.parse(new TextDecoder().decode(rm2Frame.subarray(1))).payload.data,
  );
  ini.readMessage(MSG2, rm2);
  return {
    session: new NoiseSession("initiator", ini.split()),
    hash: ini.handshakeHash,
  };
}

function binaryFrames(ws: MockWS): Uint8Array[] {
  return ws.sent.filter(
    (frame): frame is Uint8Array => frame instanceof Uint8Array,
  );
}

describe("SendspinCore encryption wiring", () => {
  it("sends client/init on open with the identity client_id", async () => {
    const ws = new MockWS();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
    });
    expect(core.clientId).toHaveLength(43);

    await core.connect();

    const init = JSON.parse(ws.sent[0] as string);
    expect(init.type).toBe("client/init");
    expect(init.payload.client_id).toBe(core.clientId);
  });

  it("completes the handshake and replies to server/hello with an encrypted client/hello", async () => {
    const ws = new MockWS();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
    });
    await core.connect();

    const { serverSession } = completeHandshake(ws);
    const before = ws.sent.length;

    // Encrypted server/hello -> core routes to protocol handler -> client/hello.
    const helloPt = concat(
      Uint8Array.of(0),
      utf8.encode(JSON.stringify({ type: "server/hello", payload: {} })),
    );
    inject(ws, abuf(serverSession.encrypt(helloPt)));

    const reply = ws.sent[before];
    expect(reply).toBeInstanceOf(Uint8Array);
    const clientHello = JSON.parse(
      new TextDecoder().decode(
        serverSession.decrypt(reply as Uint8Array).subarray(1),
      ),
    );
    expect(clientHello.type).toBe("client/hello");
  });

  it("resets the transport session on socket close, so a stale frame is ignored", async () => {
    const ws = new MockWS();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
    });
    await core.connect();
    const { serverSession: session } = completeHandshake(ws);
    core._timeFilter.update(0, 500, 1_000_000);

    serverSend(ws, session, { type: "server/hello", payload: {} });
    serverSend(ws, session, {
      type: "server/activate",
      payload: { activities: ["playback"], active_roles: ["player@v1"] },
    });
    expect(
      clientControlTypes(ws, session).filter((t) => t === "client/state"),
    ).toHaveLength(1);

    // Socket close resets the transport session (state back to idle). A reconnect
    // must re-handshake before any frame is decrypted again.
    ws.close();

    // A frame on the now-dead session is not decrypted or dispatched, so no
    // further client/state is produced.
    const before = ws.sent.length;
    serverSend(ws, session, {
      type: "server/activate",
      payload: { activities: ["playback"], active_roles: ["player@v1"] },
    });
    expect(ws.sent.length).toBe(before);

    core.disconnect(); // clear the periodic state/time-sync intervals
  });

  it("resets the session on disconnect before the socket's close event arrives", async () => {
    const ws = new MockWS();
    ws.close = () => {
      ws.readyState = 3;
    };
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
    });
    await core.connect();
    completeHandshake(ws);

    core.disconnect();

    expect(
      (core as unknown as { handshakeInfo: unknown }).handshakeInfo,
    ).toBeNull();
  });

  it("refreshes core's trust snapshot after an in-band re-handshake, so a Pairing-PSK activation is accepted instead of aborted", async () => {
    const ws = new MockWS();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
    });
    await core.connect();

    const { serverSession, server, clientId, priorHash } =
      completeHandshake(ws);

    // The client's own Pairing PSK, provisioned out of band, is the re-handshake target.
    const pairingPsk = core["pskStore"].getOrCreatePairingPsk();

    // Server re-handshakes to the Pairing PSK, prologue = prior handshake hash.
    const ini = new HandshakeState({
      suite: SUITES.chacha,
      role: "initiator",
      prologue: priorHash,
      s: server,
      rs: base64urlDecode(clientId),
      psk: pairingPsk,
    });
    const rm1 = ini.writeMessage(
      MSG1,
      utf8.encode(
        JSON.stringify({ psk_id: pskId(pairingPsk), psk_category: "pr" }),
      ),
    );
    serverSend(ws, serverSession, {
      type: "noise/handshake",
      payload: { data: base64urlEncode(rm1) },
    });

    // Client's msg 2 comes back under the OLD keys; server reads it and both split.
    const rm2Frame = serverSession.decrypt(
      ws.sent[ws.sent.length - 1] as Uint8Array,
    );
    const rm2 = base64urlDecode(
      JSON.parse(new TextDecoder().decode(rm2Frame.subarray(1))).payload.data,
    );
    ini.readMessage(MSG2, rm2);
    const newServerSession = new NoiseSession("initiator", ini.split());

    // Without the fix, core's cached category snapshot stays "sentinel" and
    // PairingManager aborts with method_not_supported instead of finalizing.
    const before = ws.sent.length;
    serverSend(ws, newServerSession, {
      type: "server/activate",
      payload: {
        activities: ["pairing"],
        active_roles: [],
        pairing: { method: "pairing_psk" },
      },
    });

    const replyTypes = ws.sent
      .slice(before)
      .map(
        (frame) =>
          JSON.parse(
            new TextDecoder().decode(
              newServerSession.decrypt(frame as Uint8Array).subarray(1),
            ),
          ).type,
      );
    expect(replyTypes).toContain("client/pair-finalize");
  });

  it("drops an in-flight pairing PSK across a re-handshake, so a late finalize does not persist", async () => {
    const ws = new MockWS();
    const events: string[] = [];
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
      onPairing: (e) => events.push(e),
    });
    await core.connect();

    const { serverSession, server, clientId, priorHash } =
      completeHandshake(ws);
    const pairingPsk = core["pskStore"].getOrCreatePairingPsk();

    // Re-handshake #1: promote to the Pairing PSK so activations count as pairing.
    const s1 = rehandshakeTo(
      ws,
      serverSession,
      priorHash,
      server,
      clientId,
      pairingPsk,
      "pr",
    );

    // Pairing activate -> client mints a PSK and sends client/pair-finalize.
    const before = ws.sent.length;
    serverSend(ws, s1.session, {
      type: "server/activate",
      payload: {
        activities: ["pairing"],
        active_roles: [],
        pairing: { method: "pairing_psk" },
      },
    });
    expect(events).toContain("started");
    // Consume every reply frame to keep s1's recv nonce aligned.
    const replyTypes = ws.sent
      .slice(before)
      .map(
        (frame) =>
          JSON.parse(
            new TextDecoder().decode(
              s1.session.decrypt(frame as Uint8Array).subarray(1),
            ),
          ).type,
      );
    expect(replyTypes).toContain("client/pair-finalize");

    // Re-handshake #2: must reset the in-flight pairing state.
    const s2 = rehandshakeTo(
      ws,
      s1.session,
      s1.hash,
      server,
      clientId,
      pairingPsk,
      "pr",
    );

    // A late server/pair-finalize is now a no-op: nothing persists, no event.
    serverSend(ws, s2.session, { type: "server/pair-finalize" });
    expect(events).not.toContain("finalized");
  });

  it("retains a controller command across re-handshake when the role remains active", async () => {
    const ws = new MockWS();
    const longTermPsk = new Uint8Array(32).fill(77);
    const server = SUITES.chacha.generateKeypair();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
      longTermPsks: [
        {
          psk: base64urlEncode(longTermPsk),
          serverId: base64urlEncode(server.publicKey),
        },
      ],
    });
    await core.connect();
    // client/state waits for a synchronized clock.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (core as any).timeFilter.update(0, 500, 1_000_000);
    const { serverSession, clientId, priorHash } = completeHandshake(
      ws,
      server,
    );

    serverSend(ws, serverSession, { type: "server/hello", payload: {} });
    for (const frame of binaryFrames(ws)) serverSession.decrypt(frame);
    serverSend(ws, serverSession, {
      type: "server/activate",
      payload: {
        activities: ["playback"],
        active_roles: ["controller@v1"],
      },
    });
    serverSend(ws, serverSession, {
      type: "server/state",
      payload: {
        controller: {
          supported_commands: ["play"],
          volume: 50,
          muted: false,
          repeat: "off",
          shuffle: false,
        },
      },
    });
    const oldFrames = binaryFrames(ws);
    for (let index = 1; index < oldFrames.length; index++) {
      serverSession.decrypt(oldFrames[index]);
    }

    const rehandshake = rehandshakeTo(
      ws,
      serverSession,
      priorHash,
      server,
      clientId,
      longTermPsk,
      "lt",
    );
    const newSessionStart = binaryFrames(ws).length;
    core.sendCommand("play", undefined);
    expect(binaryFrames(ws)).toHaveLength(newSessionStart);

    serverSend(ws, rehandshake.session, { type: "server/hello", payload: {} });
    const helloFrame = binaryFrames(ws)[newSessionStart];
    expect(
      JSON.parse(
        new TextDecoder().decode(
          rehandshake.session.decrypt(helloFrame).subarray(1),
        ),
      ).type,
    ).toBe("client/hello");

    const activationStart = binaryFrames(ws).length;
    serverSend(ws, rehandshake.session, {
      type: "server/activate",
      payload: {
        activities: ["playback"],
        active_roles: ["controller@v1"],
      },
    });
    const types = binaryFrames(ws)
      .slice(activationStart)
      .map((frame) =>
        JSON.parse(
          new TextDecoder().decode(
            rehandshake.session.decrypt(frame).subarray(1),
          ),
        ),
      )
      .map((message) => message.type);
    expect(types).toContain("client/state");
    expect(types).toContain("client/command");
    core.disconnect();
  });

  it("resumes client/state after a re-handshake when the next activation is refused", async () => {
    const ws = new MockWS();
    const server = SUITES.chacha.generateKeypair();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: memStorage(),
    });
    await core.connect();
    const { serverSession, clientId, priorHash } = completeHandshake(
      ws,
      server,
    );
    core._timeFilter.update(0, 500, 1_000_000);
    serverSend(ws, serverSession, {
      type: "server/activate",
      payload: { activities: ["playback"], active_roles: ["player@v1"] },
    });
    for (const frame of binaryFrames(ws)) serverSession.decrypt(frame);

    const rehandshake = rehandshakeTo(
      ws,
      serverSession,
      priorHash,
      server,
      clientId,
      core["pskStore"].getOrCreatePairingPsk(),
      "pr",
    );
    const refusalStart = binaryFrames(ws).length;
    serverSend(ws, rehandshake.session, {
      type: "server/activate",
      payload: {
        activities: ["pairing"],
        pairing: { method: "static_pairing_code" },
      },
    });
    const types = binaryFrames(ws)
      .slice(refusalStart)
      .map(
        (frame) =>
          JSON.parse(
            new TextDecoder().decode(
              rehandshake.session.decrypt(frame).subarray(1),
            ),
          ).type,
      );
    expect(types).toContain("pair/abort");
    expect(types).toContain("client/state");
    core.disconnect();
  });

  it("exposes bound pairing tokens that rotate with the Pairing PSK", () => {
    const core = new SendspinCore({
      webSocket: new MockWS() as unknown as WebSocket,
      storage: memStorage(),
    });
    const token = core.pairingToken;
    expect(token).toHaveLength(107);
    expect(token).toMatch(/^SP:0/);
    expect("getPairingToken" in core).toBe(false);
    expect("pairingPsk" in core).toBe(false);
    const rotated = core.rotatePairingPsk();
    expect(rotated).toBe(core.pairingToken);
    expect(rotated).not.toBe(token);
  });

  it("offers pairing_psk without storage", async () => {
    const ws = new MockWS();
    const core = new SendspinCore({
      webSocket: ws as unknown as WebSocket,
      storage: null,
    });
    expect(core.pairingToken).toMatch(/^SP:0/);
    await core.connect();
    const { serverSession } = completeHandshake(ws);
    const before = ws.sent.length;
    serverSend(ws, serverSession, { type: "server/hello", payload: {} });
    const clientHello = JSON.parse(
      new TextDecoder().decode(
        serverSession.decrypt(ws.sent[before] as Uint8Array).subarray(1),
      ),
    );
    expect(clientHello.payload.supported_pair_methods).toEqual({
      pairing_psk: {},
    });
  });
});
