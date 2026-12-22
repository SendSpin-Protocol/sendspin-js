import { describe, it, expect } from "vitest";
import {
  activeRolesViolation,
  findLimitViolation,
  streamFormatViolation,
} from "../../src/core/server-limits";

const ALL_ROLES = {
  isRoleActive: () => true,
  playerCommands: ["volume", "mute", "set_output_delay"],
};
const NO_ROLES = { isRoleActive: () => false, playerCommands: [] };

// A string of exactly n UTF-8 bytes, mostly 2-byte characters, so a check counting characters fails.
const bytes = (n: number) => "é".repeat(Math.floor(n / 2)) + "a".repeat(n % 2);
const GROUP_ID = "A".repeat(43);

type Case = [string, string, (v: unknown) => object, unknown, unknown];

// [row, message type, payload for a value, last allowed value, first rejected value]
const CASES: Case[] = [
  [
    "server/hello name",
    "server/hello",
    (v) => ({ name: v }),
    bytes(64),
    bytes(65),
  ],
  [
    "server/hello languages count (max)",
    "server/hello",
    (v) => ({ name: "s", languages: v }),
    Array(8).fill("en"),
    Array(9).fill("en"),
  ],
  [
    "server/hello languages count (min)",
    "server/hello",
    (v) => ({ name: "s", languages: v }),
    ["en"],
    [],
  ],
  [
    "server/hello language tag",
    "server/hello",
    (v) => ({ name: "s", languages: [v] }),
    "a".repeat(35),
    "a".repeat(36),
  ],
  [
    "stream/clear roles",
    "stream/clear",
    (v) => ({ server_transmitted: 0, roles: v }),
    ["player"],
    [],
  ],
  ["stream/end roles", "stream/end", (v) => ({ roles: v }), ["player"], []],
  [
    "group/update group_id",
    "group/update",
    (v) => ({ playback_state: "playing", group_id: v, group_name: "g" }),
    "a-_Z9".padEnd(43, "x"),
    "1b4e28ba-2fa1-11d2-883f-0016d3cca427",
  ],
  [
    "group/update group_id as a number",
    "group/update",
    (v) => ({ playback_state: "playing", group_id: v, group_name: "g" }),
    "a-_Z9".padEnd(43, "x"),
    123,
  ],
  [
    "group/update group_name",
    "group/update",
    (v) => ({ playback_state: "playing", group_id: GROUP_ID, group_name: v }),
    bytes(64),
    bytes(65),
  ],
  [
    "player volume command (max)",
    "server/command",
    (v) => ({ player: { command: "volume", volume: v } }),
    100,
    101,
  ],
  [
    "player volume command (min)",
    "server/command",
    (v) => ({ player: { command: "volume", volume: v } }),
    0,
    -1,
  ],
  [
    "player set_output_delay command (max)",
    "server/command",
    (v) => ({ player: { command: "set_output_delay", output_delay_ms: v } }),
    5000,
    5001,
  ],
  [
    "player set_output_delay command (min)",
    "server/command",
    (v) => ({ player: { command: "set_output_delay", output_delay_ms: v } }),
    0,
    -1,
  ],
  [
    "controller state volume",
    "server/state",
    (v) => ({
      controller: {
        supported_commands: [],
        volume: v,
        muted: false,
        repeat: "off",
        shuffle: false,
      },
    }),
    100,
    101,
  ],
  [
    "metadata title",
    "server/state",
    (v) => ({ metadata: { timestamp: 0, title: v } }),
    bytes(255),
    bytes(256),
  ],
  [
    "metadata artist",
    "server/state",
    (v) => ({ metadata: { timestamp: 0, artist: v } }),
    bytes(255),
    bytes(256),
  ],
  [
    "metadata album_artist",
    "server/state",
    (v) => ({ metadata: { timestamp: 0, album_artist: v } }),
    bytes(255),
    bytes(256),
  ],
  [
    "metadata album",
    "server/state",
    (v) => ({ metadata: { timestamp: 0, album: v } }),
    bytes(255),
    bytes(256),
  ],
  [
    "metadata artwork_url",
    "server/state",
    (v) => ({ metadata: { timestamp: 0, artwork_url: v } }),
    "a".repeat(2048),
    "a".repeat(2049),
  ],
  [
    "metadata track",
    "server/state",
    (v) => ({ metadata: { timestamp: 0, track: v } }),
    1,
    0,
  ],
];

describe("findLimitViolation", () => {
  it.each(CASES)(
    "%s: accepts the limit, rejects past it",
    (_, type, payload, ok, bad) => {
      expect(
        findLimitViolation({ type, payload: payload(ok) }, ALL_ROLES),
      ).toBeNull();
      expect(
        findLimitViolation({ type, payload: payload(bad) }, ALL_ROLES),
      ).toEqual(expect.any(String));
    },
  );

  it("leaves objects for inactive roles unchecked", () => {
    for (const [, type, payload, , bad] of CASES) {
      if (type !== "server/command" && type !== "server/state") continue;
      expect(
        findLimitViolation({ type, payload: payload(bad) }, NO_ROLES),
      ).toBeNull();
    }
  });

  it("leaves a command the player does not list unchecked", () => {
    const roles = {
      isRoleActive: () => true,
      playerCommands: ["volume", "mute"],
    };
    const msg = {
      type: "server/command",
      payload: {
        player: { command: "set_output_delay", output_delay_ms: 9999 },
      },
    };
    expect(findLimitViolation(msg, roles)).toBeNull();
  });
});

describe("activeRolesViolation", () => {
  it("accepts a role id of 64 bytes and rejects one of 65", () => {
    expect(activeRolesViolation(["player@v1", "_".repeat(64)])).toBeNull();
    expect(activeRolesViolation(["_".repeat(65)])).toEqual(expect.any(String));
  });
});

describe("streamFormatViolation", () => {
  const offered = [
    { codec: "opus", sample_rate: 48000, channels: 2, bit_depth: 16 },
    { codec: "flac", sample_rate: 44100, channels: 2, bit_depth: 16 },
    { codec: "flac", sample_rate: 48000, channels: 1, bit_depth: 24 },
    { codec: "pcm", sample_rate: 48000, channels: 2, bit_depth: 16 },
  ];
  // "fLaC", the block header with its last flag, and 34 bytes of STREAMINFO.
  function flacHeader(rate = 44100, channels = 2, bits = 16): Uint8Array {
    const header = new Uint8Array(42);
    header.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
    const packed = rate * 4096 + (channels - 1) * 512 + (bits - 1) * 16;
    new DataView(header.buffer).setUint32(18, packed);
    return header;
  }
  const base64 = (data: Uint8Array) => Buffer.from(data).toString("base64");
  const flac = (header?: Uint8Array | string) => ({
    ...offered[1],
    codec_header: header instanceof Uint8Array ? base64(header) : header,
  });
  const changed = (offset: number, value: number) => {
    const header = flacHeader();
    header[offset] = value;
    return header;
  };

  it("accepts each offered format", () => {
    for (const format of [
      offered[0],
      flac(flacHeader()),
      { ...offered[2], codec_header: base64(flacHeader(48000, 1, 24)) },
      offered[3],
    ]) {
      expect(streamFormatViolation(format, offered)).toBeNull();
    }
  });

  it("ignores bit_depth for opus only", () => {
    expect(
      streamFormatViolation({ ...offered[0], bit_depth: 24 }, offered),
    ).toBeNull();
    expect(
      streamFormatViolation({ ...offered[3], bit_depth: 24 }, offered),
    ).toMatch(/did not offer/);
  });

  it.each([
    ["codec", { codec: "aac" }],
    ["sample rate", { sample_rate: 44100 }],
    ["channel count", { channels: 1 }],
  ])("rejects a %s the client did not offer", (_, change) => {
    expect(
      streamFormatViolation({ ...offered[3], ...change }, offered),
    ).toMatch(/did not offer/);
  });

  it("accepts a FLAC header without the last-metadata-block flag", () => {
    expect(streamFormatViolation(flac(changed(4, 0)), offered)).toBeNull();
  });

  it.each<[string, Uint8Array | string | undefined]>([
    ["missing", undefined],
    ["not base64", "%%%"],
    ["too short", flacHeader().slice(0, 41)],
    ["too long", new Uint8Array([...flacHeader(), 0])],
    ["without the fLaC marker", changed(0, 0x46)],
    ["with another metadata block type", changed(4, 0x81)],
    ["with another block length", changed(7, 33)],
    ["for another sample rate", flacHeader(48000)],
    ["for another channel count", flacHeader(44100, 1)],
    ["for another bit depth", flacHeader(44100, 2, 24)],
  ])("rejects a FLAC header that is %s", (_, header) => {
    expect(streamFormatViolation(flac(header), offered)).toMatch(/FLAC/);
  });
});
