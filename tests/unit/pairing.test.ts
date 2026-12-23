import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PairingManager } from "../../src/core/pairing";
import { PskStore } from "../../src/core/noise/psk";
import {
  base64urlDecode,
  base64urlEncode,
} from "../../src/core/noise/base64url";
import { pskId } from "../../src/core/noise/constants";
import type {
  ActivatePairing,
  PairCodeFormat,
  PairOutChannel,
  PairSecretLocation,
} from "../../src/types";
import { CPace } from "../../src/core/pake/cpace";
import {
  commitNonce,
  derivePairingCode,
  deriveQrPairingCode,
} from "../../src/core/pake/pin";
import { SUITES } from "../../src/core/noise/suites";
import { sha256 } from "@noble/hashes/sha2.js";

const utf8 = (s: string) => new TextEncoder().encode(s);
const EMPTY = new Uint8Array(0);
const CPACE_AD_A = utf8("server");
const CPACE_AD_B = utf8("client");
const PSK_WRAP_LABEL = utf8("sendspin-pair-psk-wrap-v1");
const NONCE_WRAP_LABEL = utf8("sendspin-pair-nonce-wrap-v1");

const HANDSHAKE_HASH = new Uint8Array(32).fill(7);

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// CPace sid = label || h || big-endian uint32 attempt counter || uint32 round.
function sidFor(index: number, round = 1): Uint8Array {
  const label = utf8("sendspin-pair-pake-v1");
  const sid = new Uint8Array(label.length + HANDSHAKE_HASH.length + 8);
  sid.set(label, 0);
  sid.set(HANDSHAKE_HASH, label.length);
  const view = new DataView(sid.buffer);
  view.setUint32(label.length + HANDSHAKE_HASH.length, index, false);
  view.setUint32(label.length + HANDSHAKE_HASH.length + 4, round, false);
  return sid;
}

// The negotiated-suite AEAD the manager uses to wrap code-flow values.
const aeadSeal = (key: Uint8Array, pt: Uint8Array) =>
  SUITES.chacha.aeadEncrypt(key, 0, EMPTY, pt);

// Server side: recover a wrapped value from the CPace ISK and sid.
function unwrap(
  label: Uint8Array,
  wrapped: Uint8Array,
  sid: Uint8Array,
  isk: Uint8Array,
): Uint8Array {
  const kWrap = sha256(concatBytes(label, sid, isk));
  return SUITES.chacha.aeadDecrypt(kWrap, 0, EMPTY, wrapped);
}

/** Server side: the payload of a pairing token, decoded per the spec. */
function decodeTokenPayload(token: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of token.slice(4).replace(/9/g, "2")) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

type OnPin = (
  pin: string | null,
  languages?: string[],
  format?: PairCodeFormat,
) => void;

interface SetupOpts {
  onPairingCode?: OnPin | null;
  pairingCodeOutChannels?: PairOutChannel[];
  pairingCodeFormats?: PairCodeFormat[];
  staticPairingCode?: string;
  staticPairingCodeLocations?: PairSecretLocation[];
  pairingPskLocations?: PairSecretLocation[];
  onEvent?: (e: string) => void;
  onOutputHold?: (held: boolean) => void;
}

function setup(opts: SetupOpts = {}) {
  const store = new PskStore(null);
  const sent: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  const events: string[] = [];
  const details: Array<string | undefined> = [];
  const holds: boolean[] = [];
  const close = vi.fn();
  const onPairingCode =
    opts.onPairingCode === undefined ? vi.fn() : opts.onPairingCode;
  const mgr = new PairingManager({
    sendControl: (m) => sent.push(m as never),
    close,
    pskStore: store,
    serverId: () => "SERVER_ID",
    handshakeHash: () => HANDSHAKE_HASH,
    aeadSeal,
    onPairingCode: onPairingCode as OnPin | null,
    pairingCodeOutChannels: opts.pairingCodeOutChannels,
    pairingCodeFormats: opts.pairingCodeFormats,
    staticPairingCode: opts.staticPairingCode,
    staticPairingCodeLocations: opts.staticPairingCodeLocations,
    pairingPskLocations: opts.pairingPskLocations,
    onEvent: (e, d) => {
      events.push(e);
      details.push(d);
      opts.onEvent?.(e);
    },
    onOutputHold: (held) => {
      holds.push(held);
      opts.onOutputHold?.(held);
    },
  });
  return { store, sent, events, details, holds, close, mgr, onPairingCode };
}

function lastOfType(
  sent: Array<{ type: string; payload?: Record<string, unknown> }>,
  type: string,
) {
  return sent.filter((m) => m.type === type).at(-1);
}

/** A dynamic pairing code activation in the digits format. */
function dynamic(): ActivatePairing {
  return { method: "dynamic_pairing_code", format: "digits" };
}

/** Drive the server (initiator) side of a PIN PAKE against the manager. */
function serverPake(pin: string, index = 1, round = 1) {
  return CPace.start({
    role: "initiator",
    prs: utf8(pin),
    sid: sidFor(index, round),
    ada: CPACE_AD_A,
    adb: CPACE_AD_B,
  });
}

/** Exchange CPace shares with the manager, so server.tag() is ready to send. */
function exchangeShares(ctx: ReturnType<typeof setup>, server: CPace): CPace {
  ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(server.publicShare) });
  const auth = lastOfType(ctx.sent, "client/pair-auth")!;
  server.derive(base64urlDecode(auth.payload!.pake_msg_2 as string));
  return server;
}

/** Send a server_kc that fails to verify. */
function failConfirm(server: CPace, mgr: PairingManager): void {
  const badTag = server.tag().slice();
  badTag[0] ^= 1;
  mgr.onPairConfirm({ server_kc: base64urlEncode(badTag) });
}

describe("PairingManager (pairing_psk)", () => {
  it("finalizes a pairing_psk flow and replaces the server's record", () => {
    const { store, sent, mgr } = setup();
    const oldPsk = new Uint8Array(32).fill(9);
    store.addLongTerm(oldPsk, "SERVER_ID");
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    expect(sent.map((m) => m.type)).toEqual([
      "client/pair-init",
      "client/pair-finalize",
    ]);
    expect(sent[0]!.payload).toEqual({ pairing_index: 1 });
    const fin = sent[1] as { type: string; payload: { long_term_psk: string } };
    expect(fin.payload.long_term_psk).toHaveLength(43);

    mgr.onPairFinalize();
    const ltPsk = base64urlDecode(fin.payload.long_term_psk);
    expect(store.lookup(pskId(ltPsk))?.serverId).toBe("SERVER_ID");
    expect(store.lookup(pskId(oldPsk))).toBeNull();
  });

  it("cancels the attempt from the started callback", () => {
    const { sent, mgr } = setup({
      onEvent: (e) => e === "started" && mgr.cancelPairing(),
    });
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    expect(lastOfType(sent, "pair/abort")!.payload!.reason).toBe(
      "user_cancelled",
    );
  });

  it("aborts a refused activation and counts it toward pairing_index", () => {
    const { sent, close, mgr } = setup();
    mgr.onRefusedActivate();
    expect(sent[0]!.type).toBe("pair/abort");
    expect(sent[0]!.payload!.reason).toBe("method_not_supported");
    expect(close).not.toHaveBeenCalled();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    expect(lastOfType(sent, "client/pair-init")!.payload).toEqual({
      pairing_index: 2,
    });
  });

  it("ignores a pairing object on a non-pairing activation", () => {
    const { sent, close, mgr } = setup();
    // Spec: "A client ignores this field when activities does not include
    // 'pairing'". No abort, no close, and no attempt started.
    mgr.onActivate(["playback"], { method: "pairing_psk" });
    expect(sent).toEqual([]);
    expect(close).not.toHaveBeenCalled();
  });

  it("clears the attempt on an inbound pair/abort but keeps the connection open", () => {
    const { close, events, mgr } = setup();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    mgr.onAbort("pairing_code_mismatch");
    expect(close).not.toHaveBeenCalled();
    expect(events).toContain("aborted");
  });

  it.each([
    ["attempt_timeout", "attempt_timeout"],
    ["concurrent_attempt", "concurrent_attempt"],
    ["method_not_supported", "method_not_supported"],
    ["pairing_code_mismatch", "pairing_code_mismatch"],
    ["user_cancelled", "user_cancelled"],
    ["enter code 123-456", "unknown"],
    ["toString", "unknown"],
    ["", "unknown"],
    [{ toString: "x" }, "unknown"],
    [["user_cancelled"], "unknown"],
  ])("reports an inbound abort reason %j as %j", (reason, detail) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { details, mgr } = setup();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    mgr.onAbort(reason);
    expect(details.at(-1)).toBe(detail);
  });

  it("reports an abort whose reason is nested too deep to serialize", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { details, mgr } = setup();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    mgr.onAbort(JSON.parse("[".repeat(20000) + "]".repeat(20000)));
    expect(details.at(-1)).toBe("unknown");
  });

  it("ignores an inbound pair/abort when no attempt is in progress", () => {
    const { close, events, mgr } = setup();
    mgr.onAbort("pairing_code_mismatch");
    expect(close).not.toHaveBeenCalled();
    expect(events).not.toContain("aborted");
  });

  it("supersedes a running attempt when another pairing activate arrives", () => {
    const { sent, events, mgr } = setup();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    // The first attempt is abandoned and the second mints its own PSK, so the
    // client's activate count keeps pace with the server's.
    const finalizes = sent.filter((m) => m.type === "client/pair-finalize");
    expect(finalizes).toHaveLength(2);
    expect(finalizes[0]!.payload!.long_term_psk).not.toBe(
      finalizes[1]!.payload!.long_term_psk,
    );
    expect(events).toEqual(["started", "aborted", "started"]);
  });

  it("discards the pending PSK on leave-pairing (non-pairing activate)", () => {
    const { store, sent, close, mgr } = setup();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    const fin = lastOfType(sent, "client/pair-finalize") as {
      payload: { long_term_psk: string };
    };
    mgr.onActivate(["playback"]); // leave pairing without finalize
    // The server left pairing itself, so a later server/pair-finalize is out of sequence.
    mgr.onPairFinalize();
    expect(close).toHaveBeenCalled();
    expect(
      store.lookup(pskId(base64urlDecode(fin.payload.long_term_psk))),
    ).toBeNull();
  });
});

describe("client/hello supported_pair_methods", () => {
  it("advertises only pairing_psk by default, with no locations hint", () => {
    const { mgr } = setup({ onPairingCode: null });
    // The hint says where the operator finds the secret, which only the
    // integrator knows, so an unconfigured client claims nothing.
    expect(mgr.supportedPairMethods()).toEqual({ pairing_psk: {} });
  });

  it("advertises dynamic_pairing_code with out_channels and the digits format when onPairingCode is set", () => {
    const { mgr } = setup({ onPairingCode: vi.fn() });
    expect(mgr.supportedPairMethods().dynamic_pairing_code).toEqual({
      out_channels: ["display"],
      formats: ["digits"],
    });
  });

  it("advertises the configured out-channels", () => {
    const { mgr } = setup({
      onPairingCode: vi.fn(),
      pairingCodeOutChannels: ["display", "speaker"],
    });
    expect(
      mgr.supportedPairMethods().dynamic_pairing_code!.out_channels,
    ).toEqual(["display", "speaker"]);
  });

  it("advertises static_pairing_code without a locations hint when unconfigured", () => {
    const { mgr } = setup({
      onPairingCode: null,
      staticPairingCode: "12345678",
    });
    expect(mgr.supportedPairMethods().static_pairing_code).toEqual({});
  });

  it("omits an empty locations list rather than advertising it", () => {
    const { mgr } = setup({
      onPairingCode: null,
      staticPairingCode: "12345678",
      staticPairingCodeLocations: [],
    });
    expect(mgr.supportedPairMethods().static_pairing_code).toEqual({});
  });

  it("advertises the configured secret locations", () => {
    const { mgr } = setup({
      onPairingCode: null,
      staticPairingCode: "12345678",
      staticPairingCodeLocations: ["device", "leaflet"],
      pairingPskLocations: ["leaflet"],
    });
    expect(mgr.supportedPairMethods()).toEqual({
      pairing_psk: { locations: ["leaflet"] },
      static_pairing_code: { locations: ["device", "leaflet"] },
    });
  });

  it("advertises the configured formats and rejects ones client/hello may not carry", () => {
    const { mgr } = setup({ pairingCodeFormats: ["digits", "qr_code"] });
    expect(mgr.supportedPairMethods().dynamic_pairing_code!.formats).toEqual([
      "digits",
      "qr_code",
    ]);
    expect(() => setup({ pairingCodeFormats: [] })).toThrow(/not be empty/);
    expect(() =>
      setup({
        pairingCodeFormats: ["qr_code"],
        pairingCodeOutChannels: ["speaker"],
      }),
    ).toThrow(/display/);
  });

  it("rejects a malformed static PIN", () => {
    expect(() => setup({ staticPairingCode: "1234" })).toThrow(
      /8 decimal digits/,
    );
    expect(() => setup({ staticPairingCode: "abcdefgh" })).toThrow(
      /8 decimal digits/,
    );
  });
});

describe("PairingManager (dynamic_pairing_code)", () => {
  /** The PIN most recently surfaced to the app. */
  function shownPin(ctx: ReturnType<typeof setup>): string {
    return (ctx.onPairingCode as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => c[0])
      .filter((p): p is string => typeof p === "string")
      .at(-1)!;
  }

  /** Run one round of the current attempt up to the server's confirmation. */
  function startRound(
    ctx: ReturnType<typeof setup>,
    index: number,
    round: number,
  ): CPace {
    ctx.mgr.onPairInit(
      round === 1
        ? { nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)) }
        : {},
    );
    return exchangeShares(ctx, serverPake(shownPin(ctx), index, round));
  }

  function failRound(
    ctx: ReturnType<typeof setup>,
    index: number,
    round: number,
  ): void {
    failConfirm(startRound(ctx, index, round), ctx.mgr);
  }

  /** The number of failed rounds the open window takes before it aborts. */
  function roundsLeft(ctx: ReturnType<typeof setup>, index: number): number {
    const before = ctx.sent.length;
    ctx.mgr.onActivate(["pairing"], dynamic());
    for (let round = 1; round <= 25; round++) {
      failRound(ctx, index, round);
      if (ctx.sent.slice(before).some((m) => m.type === "pair/abort")) {
        return round;
      }
    }
    throw new Error("the window never ran out of rounds");
  }

  function runToConfirm(opts: SetupOpts = {}, languages?: unknown) {
    const ctx = setup({
      onPairingCode: vi.fn(),
      ...opts,
    });
    ctx.mgr.onServerHello(languages);
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());

    // client/pair-init carries commit_B = SHA-256(nonce_B).
    const init = lastOfType(ctx.sent, "client/pair-init")!;
    const commitB = base64urlDecode(init.payload!.commit_B as string);
    expect(commitB).toHaveLength(32);

    // server/pair-init carries only nonce_A.
    const nonceA = new Uint8Array(32).fill(0xa1);
    ctx.mgr.onPairInit({ nonce_A: base64urlEncode(nonceA) });
    const pin = shownPin(ctx);
    expect(pin).toMatch(/^[0-9]{6}$/);

    // server/pair-auth: the server's CPace share; expect client/pair-auth back.
    const server = serverPake(pin);
    ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(server.publicShare) });
    const auth = lastOfType(ctx.sent, "client/pair-auth")!;
    server.derive(base64urlDecode(auth.payload!.pake_msg_2 as string));
    return { ...ctx, server, nonceA, commitB, shownPin: pin };
  }

  it("completes the full flow and persists the long-term PSK", () => {
    const ctx = runToConfirm();
    const {
      mgr,
      sent,
      server,
      store,
      onPairingCode,
      nonceA,
      commitB,
      shownPin,
    } = ctx;

    mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });

    // client/pair-confirm opens the commitment and proves the PAKE.
    const confirm = lastOfType(sent, "client/pair-confirm")!;
    expect(
      server.verify(base64urlDecode(confirm.payload!.client_kc as string)),
    ).toBe(true);
    expect(confirm.payload!.nonce_B).toBeUndefined();
    const nonceB = unwrap(
      NONCE_WRAP_LABEL,
      base64urlDecode(confirm.payload!.wrapped_nonce_B as string),
      sidFor(1),
      server.isk,
    );
    expect(commitNonce(nonceB)).toEqual(commitB);
    expect(derivePairingCode(HANDSHAKE_HASH, nonceA, nonceB)).toBe(shownPin);

    // client/pair-finalize follows back-to-back, carrying the wrapped PSK.
    const fin = lastOfType(sent, "client/pair-finalize")!;
    expect(fin.payload!.wrapped_psk).toHaveLength(64);
    expect(fin.payload!.long_term_psk).toBeUndefined();

    mgr.onPairFinalize();
    // The server unwraps with the shared CPace output and recovers the PSK.
    const ltPsk = unwrap(
      PSK_WRAP_LABEL,
      base64urlDecode(fin.payload!.wrapped_psk as string),
      sidFor(1),
      server.isk,
    );
    expect(store.lookup(pskId(ltPsk))?.serverId).toBe("SERVER_ID");
    // The PIN display is cleared when the attempt ends.
    expect(
      (onPairingCode as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
    ).toBe(null);
  });

  it("shows a qr_code attempt as a version 1 token and runs CPace on the raw code", () => {
    const { mgr, sent, onPairingCode } = setup({
      onPairingCode: vi.fn(),
      pairingCodeFormats: ["qr_code"],
    });
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], {
      method: "dynamic_pairing_code",
      format: "qr_code",
    });
    const nonceA = new Uint8Array(32).fill(0xa1);
    mgr.onPairInit({ nonce_A: base64urlEncode(nonceA) });
    const [token, , format] = (onPairingCode as ReturnType<typeof vi.fn>).mock
      .calls[0]!;
    expect(format).toBe("qr_code");
    expect(token).toMatch(/^SP:1[A-Z3-9]{39}$/);

    // The server scans the token and feeds the raw 24-byte code to CPace.
    const code = decodeTokenPayload(token);
    expect(code).toHaveLength(24);
    const server = CPace.start({
      role: "initiator",
      prs: code,
      sid: sidFor(1),
      ada: CPACE_AD_A,
      adb: CPACE_AD_B,
    });
    mgr.onPairAuth({ pake_msg_1: base64urlEncode(server.publicShare) });
    const auth = lastOfType(sent, "client/pair-auth")!;
    server.derive(base64urlDecode(auth.payload!.pake_msg_2 as string));
    mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });

    const confirm = lastOfType(sent, "client/pair-confirm")!;
    expect(
      server.verify(base64urlDecode(confirm.payload!.client_kc as string)),
    ).toBe(true);
    const nonceB = unwrap(
      NONCE_WRAP_LABEL,
      base64urlDecode(confirm.payload!.wrapped_nonce_B as string),
      sidFor(1),
      server.isk,
    );
    expect(deriveQrPairingCode(HANDSHAKE_HASH, nonceA, nonceB)).toEqual(code);
  });

  it("forwards the server/hello languages alongside the PIN", () => {
    const ctx = runToConfirm({}, ["ca", "es", "en"]);
    const call = (
      ctx.onPairingCode as ReturnType<typeof vi.fn>
    ).mock.calls.find((c) => typeof c[0] === "string")!;
    expect(call[1]).toEqual(["ca", "es", "en"]);
  });

  it.each([
    ["not an array", "en" as unknown],
    ["an empty list", []],
    ["non-string members", ["en", 7]],
    ["a blank tag", ["en", ""]],
  ])("drops a languages hint that is %s", (_label, languages) => {
    const ctx = runToConfirm({}, languages);
    const call = (
      ctx.onPairingCode as ReturnType<typeof vi.fn>
    ).mock.calls.find((c) => typeof c[0] === "string")!;
    // Informational only: a malformed hint is never grounds for pair/abort.
    expect(call[1]).toBeUndefined();
    expect(lastOfType(ctx.sent, "pair/abort")).toBeUndefined();
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("omits languages when server/hello carries none", () => {
    const ctx = runToConfirm();
    const call = (
      ctx.onPairingCode as ReturnType<typeof vi.fn>
    ).mock.calls.find((c) => typeof c[0] === "string")!;
    expect(call[1]).toBeUndefined();
  });

  it("keeps the server/hello languages across a re-handshake", () => {
    const ctx = runToConfirm({}, ["ca", "en"]);
    ctx.mgr.reset();
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.onPairInit({ nonce_A: base64urlEncode(new Uint8Array(32)) });
    const call = (ctx.onPairingCode as ReturnType<typeof vi.fn>).mock.calls.at(
      -1,
    )!;
    expect(call[0]).toMatch(/^[0-9]{6}$/);
    expect(call[1]).toEqual(["ca", "en"]);
  });

  it("asks for another round with the same code on a bad server tag", () => {
    const ctx = runToConfirm();
    failConfirm(ctx.server, ctx.mgr);
    expect(lastOfType(ctx.sent, "client/pair-retry")!.payload).toEqual({});
    expect(lastOfType(ctx.sent, "pair/abort")).toBeUndefined();

    // Later rounds carry no nonce_A and bind their own round number into the sid.
    ctx.mgr.onPairInit({});
    expect(shownPin(ctx)).toBe(ctx.shownPin);
    const server = serverPake(ctx.shownPin, 1, 2);
    ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(server.publicShare) });
    const auth = lastOfType(ctx.sent, "client/pair-auth")!;
    server.derive(base64urlDecode(auth.payload!.pake_msg_2 as string));
    ctx.mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });
    const confirm = lastOfType(ctx.sent, "client/pair-confirm")!;
    expect(
      server.verify(base64urlDecode(confirm.payload!.client_kc as string)),
    ).toBe(true);
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("fails closed on a nonce_A in a later round", () => {
    const ctx = runToConfirm();
    failConfirm(ctx.server, ctx.mgr);
    ctx.mgr.onPairInit({
      nonce_A: base64urlEncode(new Uint8Array(32).fill(0xb2)),
    });
    expect(ctx.close).toHaveBeenCalled();
  });

  it("waits for a pairing window before it starts or shows a code", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(ctx.sent).toEqual([
      { type: "client/pair-pending", payload: { pairing_index: 1 } },
    ]);
    expect(ctx.events).toEqual(["pending"]);
    expect(ctx.onPairingCode).not.toHaveBeenCalled();
    expect(ctx.close).not.toHaveBeenCalled();

    ctx.mgr.openPairingWindow();
    expect(lastOfType(ctx.sent, "client/pair-init")!.payload).toMatchObject({
      pairing_index: 1,
    });
    expect(ctx.events).toEqual(["pending", "started"]);
  });

  it("starts immediately when the window was already open", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(lastOfType(ctx.sent, "client/pair-pending")).toBeUndefined();
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeDefined();
  });

  it("cancels the attempt from the started callback", () => {
    const ctx = setup({
      onPairingCode: vi.fn(),
      onEvent: (e) => e === "started" && ctx.mgr.cancelPairing(),
    });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(ctx.sent.map((m) => m.type)).toEqual([
      "client/pair-init",
      "pair/abort",
    ]);
  });

  it("exhausts the window on its 20th failed round, and still offers the method", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    expect(roundsLeft(ctx, 1)).toBe(20);
    expect(lastOfType(ctx.sent, "pair/abort")!.payload!.reason).toBe(
      "pairing_code_mismatch",
    );
    expect(ctx.mgr.supportedPairMethods().dynamic_pairing_code).toBeDefined();

    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(ctx.sent.at(-1)).toEqual({
      type: "client/pair-pending",
      payload: { pairing_index: 2 },
    });

    // A new window starts the waiting attempt with fresh counts.
    ctx.mgr.openPairingWindow();
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-init");
    ctx.mgr.onActivate(["playback"]);
    expect(roundsLeft(ctx, 3)).toBe(20);
  });

  it("counts an abandoned attempt only once the code was shown", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.onActivate(["playback"]);

    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.onPairInit({
      nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)),
    });
    ctx.mgr.onActivate(["playback"]);
    expect(roundsLeft(ctx, 3)).toBe(19);
  });

  it("counts the round whose server tag verified", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    failRound(ctx, 1, 1);
    failRound(ctx, 1, 2);
    const server = startRound(ctx, 1, 3);
    ctx.mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });
    ctx.mgr.onActivate(["playback"]);
    expect(roundsLeft(ctx, 2)).toBe(17);
  });

  it("counts a verified round in its own window, not in a newer one", () => {
    const ctx = runToConfirm();
    ctx.mgr.openPairingWindow();
    ctx.mgr.onPairConfirm({ server_kc: base64urlEncode(ctx.server.tag()) });
    ctx.mgr.onActivate(["playback"]);
    expect(roundsLeft(ctx, 2)).toBe(20);
  });

  it("keeps the window and its counts across a dropped connection", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    failRound(ctx, 1, 1);
    failRound(ctx, 1, 2);
    ctx.mgr.reset();
    expect(roundsLeft(ctx, 1)).toBe(18);

    ctx.mgr.reset();
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it("reports a waiting attempt lost with its connection, and nothing without one", () => {
    const { mgr, events, details } = setup();
    mgr.reset();
    expect(events).toEqual([]);

    mgr.onActivate(["pairing"], dynamic());
    mgr.reset();
    mgr.reset();
    expect(events).toEqual(["pending", "aborted"]);
    expect(details.at(-1)).toBe("connection_reset");
  });

  it("gives a running attempt no extra rounds when a new window opens", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    for (let round = 1; round <= 19; round++) failRound(ctx, 1, round);
    ctx.mgr.openPairingWindow();
    expect(lastOfType(ctx.sent, "pair/abort")).toBeUndefined();
    failRound(ctx, 1, 20);
    expect(lastOfType(ctx.sent, "pair/abort")!.payload!.reason).toBe(
      "pairing_code_mismatch",
    );
    // The new window is untouched by the old attempt.
    expect(roundsLeft(ctx, 2)).toBe(20);
  });

  it("leaves no window open when a pairing completes after a second gesture", () => {
    const ctx = runToConfirm();
    ctx.mgr.openPairingWindow();
    ctx.mgr.onPairConfirm({ server_kc: base64urlEncode(ctx.server.tag()) });
    ctx.mgr.onPairFinalize();
    expect(ctx.events).toContain("finalized");
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it("fails closed on a low-order server share", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.onPairInit({
      nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)),
    });
    ctx.mgr.onPairAuth({
      pake_msg_1: base64urlEncode(new Uint8Array(32)), // u = 0
    });
    expect(lastOfType(ctx.sent, "pair/abort")).toBeUndefined();
    expect(ctx.close).toHaveBeenCalledOnce();
  });

  it("fails closed on out-of-order pairing messages", () => {
    const { mgr, sent, close } = setup({
      onPairingCode: vi.fn(),
    });
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], dynamic());
    mgr.onPairConfirm({ server_kc: base64urlEncode(new Uint8Array(64)) });
    expect(lastOfType(sent, "pair/abort")).toBeUndefined();
    expect(close).toHaveBeenCalled();
  });

  it("clears the PIN display on leave-pairing", () => {
    const ctx = runToConfirm();
    ctx.mgr.onActivate(["playback"]); // leave pairing
    expect(
      (ctx.onPairingCode as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0],
    ).toBe(null);
  });

  it("cancels an in-progress attempt with user_cancelled", () => {
    const ctx = runToConfirm();
    ctx.mgr.cancelPairing();
    expect(lastOfType(ctx.sent, "pair/abort")!.payload!.reason).toBe(
      "user_cancelled",
    );
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("keeps the connection open and advances pairing_index on a retry", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(
      lastOfType(ctx.sent, "client/pair-init")!.payload!.pairing_index,
    ).toBe(1);
    // First attempt aborts (PIN too short); the connection stays open.
    ctx.mgr.onActivate(["playback"]);
    expect(ctx.close).not.toHaveBeenCalled();
    // A fresh pairing activate starts a new attempt with the next index.
    ctx.mgr.onActivate(["pairing"], dynamic());
    expect(
      lastOfType(ctx.sent, "client/pair-init")!.payload!.pairing_index,
    ).toBe(2);
  });

  it("fails closed on server/pair-finalize before the client finalized", () => {
    const ctx = runToConfirm();
    ctx.mgr.onPairFinalize();
    expect(ctx.close).toHaveBeenCalled();
  });

  it("fails closed on a pairing message when no attempt ran", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(new Uint8Array(32)) });
    expect(ctx.close).toHaveBeenCalled();
  });

  it.each([
    [
      "server/pair-init",
      (mgr: PairingManager) =>
        mgr.onPairInit({ nonce_A: base64urlEncode(new Uint8Array(32)) }),
    ],
    [
      "server/pair-auth",
      (mgr: PairingManager) =>
        mgr.onPairAuth({ pake_msg_1: base64urlEncode(new Uint8Array(32)) }),
    ],
    [
      "server/pair-confirm",
      (mgr: PairingManager) =>
        mgr.onPairConfirm({ server_kc: base64urlEncode(new Uint8Array(64)) }),
    ],
    ["server/pair-finalize", (mgr: PairingManager) => mgr.onPairFinalize()],
  ])("silently discards a stray %s after the client aborted", (_type, send) => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.cancelPairing(); // attempt ends, connection stays open
    send(ctx.mgr);
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("stops discarding stray pairing messages at the next server/activate", () => {
    const ctx = setup({ onPairingCode: vi.fn() });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.cancelPairing();
    ctx.mgr.onActivate(["playback"]);
    ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(new Uint8Array(32)) });
    expect(ctx.close).toHaveBeenCalled();
  });
});

describe("PairingManager (static_pairing_code)", () => {
  const STATIC_PIN = "31415926";

  function staticSetup() {
    return setup({
      onPairingCode: null,
      staticPairingCode: STATIC_PIN,
    });
  }

  function completeFrom(ctx: ReturnType<typeof staticSetup>, index = 1) {
    const server = serverPake(STATIC_PIN, index);
    ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(server.publicShare) });
    const auth = lastOfType(ctx.sent, "client/pair-auth")!;
    server.derive(base64urlDecode(auth.payload!.pake_msg_2 as string));
    ctx.mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });
    return server;
  }

  /** Run the current attempt up to a server_kc that fails. */
  function failAttempt(ctx: ReturnType<typeof staticSetup>, index: number) {
    failConfirm(exchangeShares(ctx, serverPake(STATIC_PIN, index)), ctx.mgr);
  }

  it("signals pair-pending and waits for the gesture before sending pair-init", () => {
    const ctx = staticSetup();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")!.payload).toEqual({
      pairing_index: 1,
    });
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeUndefined();
    expect(ctx.events).toContain("pending");

    ctx.mgr.openPairingWindow();
    const init = lastOfType(ctx.sent, "client/pair-init")!;
    // pairing_index, but no commit_B in static PIN.
    expect(init.payload).toEqual({ pairing_index: 1 });

    const server = completeFrom(ctx);
    const confirm = lastOfType(ctx.sent, "client/pair-confirm")!;
    expect(
      server.verify(base64urlDecode(confirm.payload!.client_kc as string)),
    ).toBe(true);
    expect(confirm.payload!.wrapped_nonce_B).toBeUndefined();

    const fin = lastOfType(ctx.sent, "client/pair-finalize")!;
    ctx.mgr.onPairFinalize();
    const ltPsk = unwrap(
      PSK_WRAP_LABEL,
      base64urlDecode(fin.payload!.wrapped_psk as string),
      sidFor(1),
      server.isk,
    );
    expect(ctx.store.lookup(pskId(ltPsk))?.serverId).toBe("SERVER_ID");
  });

  it("reports an abandoned gesture-gated attempt so the app can drop its prompt", () => {
    const ctx = staticSetup();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(ctx.events).toEqual(["pending"]);
    // The server may leave pairing without first sending pair/abort, which is
    // only a SHOULD, so the client has to surface the end of the attempt itself.
    ctx.mgr.onActivate(["playback"]);
    expect(ctx.events).toEqual(["pending", "aborted"]);
    expect(ctx.details.at(-1)).toBe("server_cancelled");
  });

  it("supersedes a gesture-gated attempt and re-signals under the new index", () => {
    const ctx = staticSetup();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    // Without counting the second activate the eventual pair-init would carry a
    // stale index, which the server discards silently and pairing wedges.
    expect(lastOfType(ctx.sent, "client/pair-pending")!.payload).toEqual({
      pairing_index: 2,
    });
    ctx.mgr.openPairingWindow();
    expect(lastOfType(ctx.sent, "client/pair-init")!.payload).toEqual({
      pairing_index: 2,
    });
  });

  it("starts immediately, with no pair-pending, when the window was already open", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")).toBeUndefined();
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeDefined();
  });

  it("aborts on a wrong code without asking for another round", () => {
    const ctx = staticSetup();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    ctx.mgr.openPairingWindow();
    failAttempt(ctx, 1);
    expect(lastOfType(ctx.sent, "pair/abort")!.payload!.reason).toBe(
      "pairing_code_mismatch",
    );
    expect(lastOfType(ctx.sent, "client/pair-retry")).toBeUndefined();
  });

  it("closes the window on a completed pairing", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    completeFrom(ctx);
    ctx.mgr.onPairFinalize();
    // A new activate must wait for a fresh gesture.
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    const inits = ctx.sent.filter((m) => m.type === "client/pair-init");
    expect(inits).toHaveLength(1);
  });

  it("exhausts the window on its fifth attempt", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    for (let index = 1; index <= 5; index++) {
      ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      expect(
        lastOfType(ctx.sent, "client/pair-init")!.payload!.pairing_index,
      ).toBe(index);
      failAttempt(ctx, index);
    }
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")!.payload).toEqual({
      pairing_index: 6,
    });
    ctx.mgr.openPairingWindow();
    expect(lastOfType(ctx.sent, "client/pair-init")!.payload).toEqual({
      pairing_index: 6,
    });
  });

  it.each([
    [
      "the server leaves pairing",
      (mgr: PairingManager) => mgr.onActivate(["playback"]),
    ],
    ["the connection drops", (mgr: PairingManager) => mgr.reset()],
    [
      "the server aborts",
      (mgr: PairingManager) => mgr.onAbort("user_cancelled"),
    ],
  ])("counts an attempt from server/pair-auth on, when %s", (_, end) => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    const attempt = (sendAuth: boolean) => {
      ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      expect(ctx.sent.at(-1)!.type).toBe("client/pair-init");
      if (sendAuth) {
        const { publicShare } = serverPake(STATIC_PIN);
        ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(publicShare) });
      }
      end(ctx.mgr);
    };
    for (let i = 0; i < 6; i++) attempt(false);
    for (let i = 0; i < 5; i++) attempt(true);
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it.each([
    ["too short", new Uint8Array(31).fill(1)],
    ["a low-order point", new Uint8Array(32)],
  ])("counts an attempt whose server/pair-auth share is %s", (_, share) => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    for (let i = 1; i <= 5; i++) {
      ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      expect(ctx.sent.at(-1)!.type).toBe("client/pair-init");
      ctx.mgr.onPairAuth({ pake_msg_1: base64urlEncode(share) });
      expect(ctx.close).toHaveBeenCalledTimes(i);
      ctx.mgr.reset();
    }
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it("completes the attempt that exhausts the window", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    for (let index = 1; index <= 4; index++) {
      ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      failAttempt(ctx, index);
    }
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    completeFrom(ctx, 5);
    ctx.mgr.onPairFinalize();
    expect(ctx.events.at(-1)).toBe("finalized");
  });

  it("counts a failed attempt in the window it started in", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    ctx.mgr.openPairingWindow();
    failAttempt(ctx, 1);
    for (let index = 2; index <= 6; index++) {
      ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      expect(ctx.sent.at(-1)!.type).toBe("client/pair-init");
      failAttempt(ctx, index);
    }
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it("keeps the window and its counts when the connection of an attempt drops", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    for (let index = 1; index <= 4; index++) {
      ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      failAttempt(ctx, index);
    }
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    ctx.mgr.reset();

    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")).toBeUndefined();
    failAttempt(ctx, 1);
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(ctx.sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it("keeps a window with no attempt open across a drop", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    ctx.mgr.reset();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")).toBeUndefined();
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeDefined();
  });

  it("closes an open window on cancelPairing with no attempt running", () => {
    const ctx = staticSetup();
    ctx.mgr.openPairingWindow();
    ctx.mgr.cancelPairing();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")).toBeDefined();
  });
});

describe("PairingManager output hold", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A dynamic attempt that shows its code and then outlives its window. */
  function outlivingAttempt(opts: SetupOpts = {}) {
    const ctx = setup({ onPairingCode: vi.fn(), ...opts });
    ctx.mgr.openPairingWindow();
    vi.advanceTimersByTime(250_000);
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.onPairInit({
      nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)),
    });
    vi.advanceTimersByTime(60_000); // the window ends at 300 s
    expect(ctx.holds).toEqual([true]);
    return ctx;
  }

  it("holds from the window opening until it expires", () => {
    const { mgr, holds } = setup();
    mgr.openPairingWindow();
    expect(holds).toEqual([true]);
    vi.advanceTimersByTime(299_999);
    expect(holds).toEqual([true]);
    vi.advanceTimersByTime(1);
    expect(holds).toEqual([true, false]);
  });

  it("does not hold while an attempt only waits for a window", () => {
    const { mgr, holds } = setup();
    mgr.onActivate(["pairing"], dynamic());
    expect(holds).toEqual([]);
  });

  it("fires once when a second window replaces the first", () => {
    const { mgr, holds } = setup();
    mgr.openPairingWindow();
    mgr.openPairingWindow();
    expect(holds).toEqual([true]);
    mgr.cancelPairing();
    expect(holds).toEqual([true, false]);
  });

  it("never holds without the dynamic pairing code", () => {
    const { mgr, holds } = setup({
      onPairingCode: null,
      staticPairingCode: "31415926",
    });
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    mgr.cancelPairing();
    expect(holds).toEqual([]);
  });

  it("holds during a static attempt when the dynamic code is offered too", () => {
    const { mgr, holds } = setup({ staticPairingCode: "31415926" });
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(holds).toEqual([true]);
  });

  it("holds before the attempt starts and releases after the code is hidden", () => {
    const order: string[] = [];
    const { mgr } = setup({
      onPairingCode: (code) => order.push(code === null ? "hide" : "show"),
      onEvent: (e) => order.push(e),
      onOutputHold: (held) => order.push(held ? "hold" : "release"),
    });
    mgr.onActivate(["pairing"], dynamic());
    mgr.openPairingWindow();
    mgr.onPairInit({ nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)) });
    mgr.cancelPairing();
    expect(order).toEqual([
      "pending",
      "hold",
      "started",
      "show",
      "hide",
      "release",
      "aborted",
    ]);
  });

  it("starts nothing when the app cancels from the hold callback", () => {
    const ctx = setup({
      onOutputHold: (held) => held && ctx.mgr.cancelPairing(),
    });
    ctx.mgr.onActivate(["pairing"], dynamic());
    ctx.mgr.openPairingWindow();
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeUndefined();
    expect(ctx.holds).toEqual([true, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases on a completed pairing", () => {
    const ctx = setup();
    const { mgr, holds, onPairingCode } = ctx;
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], dynamic());
    mgr.onPairInit({ nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)) });
    const pin = (onPairingCode as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const server = exchangeShares(ctx, serverPake(pin));
    mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });
    expect(holds).toEqual([true]);
    mgr.onPairFinalize();
    expect(holds).toEqual([true, false]);
  });

  it("keeps the window and the hold when a server pairs with the token", () => {
    const { mgr, holds, sent } = setup();
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], { method: "pairing_psk" });
    mgr.onPairFinalize();
    expect(holds).toEqual([true]);

    mgr.onActivate(["pairing"], dynamic());
    expect(sent.at(-1)!.type).toBe("client/pair-init");
    mgr.cancelPairing();
    expect(holds).toEqual([true, false]);
  });

  it("releases even if hiding the code throws", () => {
    const { mgr, holds } = outlivingAttempt({
      onPairingCode: (code) => {
        if (code === null) throw new Error("app bug");
      },
    });
    expect(() => mgr.onAbort("user_cancelled")).toThrow("app bug");
    expect(holds).toEqual([true, false]);
  });

  it("keeps holding while an exhausted window is open", () => {
    const ctx = setup({ staticPairingCode: "31415926" });
    const { mgr, holds, sent } = ctx;
    mgr.openPairingWindow();
    for (let index = 1; index <= 5; index++) {
      mgr.onActivate(["pairing"], { method: "static_pairing_code" });
      const server = exchangeShares(ctx, serverPake("00000000", index));
      mgr.onPairConfirm({ server_kc: base64urlEncode(server.tag()) });
    }
    mgr.onActivate(["pairing"], dynamic());
    expect(sent.at(-1)!.type).toBe("client/pair-pending");
    expect(holds).toEqual([true]);
    vi.advanceTimersByTime(300_000);
    expect(holds).toEqual([true, false]);
  });

  it("keeps holding across a drop while the window is open", () => {
    const { mgr, holds } = setup();
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], dynamic());
    mgr.reset();
    expect(holds).toEqual([true]);
  });

  it.each<[string, (mgr: PairingManager) => void]>([
    ["a drop or re-handshake", (mgr) => mgr.reset()],
    ["the attempt timeout", () => vi.advanceTimersByTime(120_000)],
    ["leaving pairing", (mgr) => mgr.onActivate(["playback"])],
    ["a newer attempt", (mgr) => mgr.onActivate(["pairing"], dynamic())],
    ["a refused activation", (mgr) => mgr.onRefusedActivate()],
    ["an abort from the server", (mgr) => mgr.onAbort("user_cancelled")],
    ["a cancellation", (mgr) => mgr.cancelPairing()],
    ["a protocol error", (mgr) => mgr.onPairFinalize()],
  ])("releases an attempt that outlived its window on %s", (_label, end) => {
    const { mgr, holds } = outlivingAttempt();
    end(mgr);
    expect(holds).toEqual([true, false]);
  });
});

describe("PairingManager timers", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("aborts with attempt_timeout two minutes after pair-init", () => {
    const { mgr, sent, close } = setup({
      onPairingCode: vi.fn(),
    });
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], dynamic());
    vi.advanceTimersByTime(120_000);
    expect(lastOfType(sent, "pair/abort")!.payload!.reason).toBe(
      "attempt_timeout",
    );
    expect(close).not.toHaveBeenCalled();
  });

  it("keeps the attempt timeout running across a retry", () => {
    const { mgr, sent, onPairingCode } = setup({
      onPairingCode: vi.fn(),
    });
    mgr.openPairingWindow();
    mgr.onActivate(["pairing"], dynamic());
    vi.advanceTimersByTime(60_000);
    mgr.onPairInit({ nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)) });
    const pin = (onPairingCode as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const server = serverPake(pin);
    mgr.onPairAuth({ pake_msg_1: base64urlEncode(server.publicShare) });
    const auth = lastOfType(sent, "client/pair-auth")!;
    server.derive(base64urlDecode(auth.payload!.pake_msg_2 as string));
    const badTag = server.tag().slice();
    badTag[0] ^= 1;
    mgr.onPairConfirm({ server_kc: base64urlEncode(badTag) });
    expect(lastOfType(sent, "client/pair-retry")).toBeDefined();
    vi.advanceTimersByTime(60_000);
    expect(lastOfType(sent, "pair/abort")!.payload!.reason).toBe(
      "attempt_timeout",
    );
  });

  it("expires an unused pairing window silently", () => {
    const ctx = setup({
      onPairingCode: null,
      staticPairingCode: "31415926",
    });
    ctx.mgr.openPairingWindow();
    vi.advanceTimersByTime(300_000);
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    // Window expired: the attempt waits for a fresh gesture.
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeUndefined();
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("lets a running attempt outlive its window, but admits no other", () => {
    const { mgr, sent, events } = setup({ onPairingCode: vi.fn() });
    mgr.openPairingWindow();
    vi.advanceTimersByTime(250_000);
    mgr.onActivate(["pairing"], dynamic());
    vi.advanceTimersByTime(60_000); // the window ends at 300 s
    mgr.onPairInit({ nonce_A: base64urlEncode(new Uint8Array(32).fill(0xa1)) });
    expect(lastOfType(sent, "pair/abort")).toBeUndefined();
    expect(events).toEqual(["started"]);

    mgr.onActivate(["pairing"], dynamic());
    expect(sent.at(-1)!.type).toBe("client/pair-pending");
  });

  it("admits nothing after the window's lifetime even if its timer is late", () => {
    const { mgr, sent, onPairingCode } = setup({ onPairingCode: vi.fn() });
    mgr.openPairingWindow();
    vi.setSystemTime(Date.now() + 300_000); // the device slept, no timer ran
    mgr.onActivate(["pairing"], dynamic());
    expect(sent.map((m) => m.type)).toEqual(["client/pair-pending"]);
    expect(onPairingCode).not.toHaveBeenCalled();
  });

  it("gives a reopened window its full lifetime", () => {
    const { mgr, sent } = setup({ onPairingCode: vi.fn() });
    mgr.openPairingWindow();
    vi.advanceTimersByTime(200_000);
    mgr.openPairingWindow();
    vi.advanceTimersByTime(200_000);
    mgr.onActivate(["pairing"], dynamic());
    expect(sent.at(-1)!.type).toBe("client/pair-init");
  });

  it("leaves no timer behind after cancelPairing", () => {
    const { mgr } = setup({ onPairingCode: vi.fn() });
    mgr.openPairingWindow();
    mgr.cancelPairing();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits indefinitely for the gesture, leaving the timeout to the server", () => {
    const ctx = setup({
      onPairingCode: null,
      staticPairingCode: "31415926",
    });
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    vi.advanceTimersByTime(600_000);
    expect(ctx.close).not.toHaveBeenCalled();
    expect(lastOfType(ctx.sent, "pair/abort")).toBeUndefined();
    // The gesture still starts the attempt after the wait.
    ctx.mgr.openPairingWindow();
    expect(lastOfType(ctx.sent, "client/pair-init")).toBeDefined();
  });

  it("keeps the window open after a timed-out attempt", () => {
    const ctx = setup({
      onPairingCode: null,
      staticPairingCode: "31415926",
    });
    ctx.mgr.openPairingWindow();
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    vi.advanceTimersByTime(120_000);
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    expect(lastOfType(ctx.sent, "client/pair-pending")).toBeUndefined();
    expect(
      lastOfType(ctx.sent, "client/pair-init")!.payload!.pairing_index,
    ).toBe(2);
  });

  it("static attempts also honor the attempt timeout", () => {
    const ctx = setup({
      onPairingCode: null,
      staticPairingCode: "31415926",
    });
    ctx.mgr.onActivate(["pairing"], { method: "static_pairing_code" });
    ctx.mgr.openPairingWindow();
    vi.advanceTimersByTime(120_000);
    expect(lastOfType(ctx.sent, "pair/abort")!.payload!.reason).toBe(
      "attempt_timeout",
    );
  });
});

// Sanity: commitments are domain-separated SHA-256 (matches the server).
describe("commitment", () => {
  it("commit_B is SHA-256('sendspin-pair-commit-v1' || nonce_B)", () => {
    const nonce = new Uint8Array(32).fill(0x5c);
    expect(commitNonce(nonce)).toEqual(
      sha256(concatBytes(utf8("sendspin-pair-commit-v1"), nonce)),
    );
  });
});
