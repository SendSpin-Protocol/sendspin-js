import { describe, it, expect } from "vitest";
import {
  activeRolesViolation,
  findLimitViolation,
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
