// Range and length limits the spec sets on values the client receives, and the
// formats it accepts. A value outside one is a protocol error, so the client
// closes the connection.

import type { SupportedFormat } from "../types.js";
import { findSupportedFormat } from "./codec-support.js";

const utf8 = new TextEncoder();

/** 32 bytes, base64url-encoded without padding. */
export const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

const ROLE_ID_MAX_BYTES = 64;
// "fLaC", a 4-byte metadata block header and the 34 bytes of STREAMINFO.
const FLAC_HEADER_BYTES = 42;
const FLAC_MARKER = 0x664c6143;

type Payload = Record<string, unknown>;

export interface ActiveRoles {
  isRoleActive(id: string): boolean;
  readonly playback: boolean;
  readonly supportedFormats: readonly SupportedFormat[];
  readonly playerCommands: readonly string[];
}

export function isJsonObject(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function overBytes(value: unknown, maxBytes: number): boolean {
  return typeof value === "string" && utf8.encode(value).length > maxBytes;
}

function outside(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && (value < min || value > max);
}

/** Describes the first out-of-range role id in server/activate active_roles, or returns null. */
export function activeRolesViolation(activeRoles: unknown): string | null {
  if (
    Array.isArray(activeRoles) &&
    activeRoles.some((id) => overBytes(id, ROLE_ID_MAX_BYTES))
  ) {
    return `a server/activate role id over ${ROLE_ID_MAX_BYTES} bytes`;
  }
  return null;
}

/**
 * Describes the first value in a server message that is outside a limit the
 * spec sets, or returns null. Objects for inactive roles stay unchecked.
 */
export function findLimitViolation(
  msg: { type: string; payload?: unknown },
  roles: ActiveRoles,
): string | null {
  const payload = isJsonObject(msg.payload) ? msg.payload : {};
  switch (msg.type) {
    case "server/hello":
      return serverHelloViolation(payload);
    case "group/update":
      return groupUpdateViolation(payload);
    case "stream/start":
      return roles.playback &&
        roles.isRoleActive("player@v1") &&
        isJsonObject(payload.player)
        ? streamFormatViolation(payload.player, roles.supportedFormats)
        : null;
    case "stream/clear":
    case "stream/end":
      return Array.isArray(payload.roles) && payload.roles.length === 0
        ? `a ${msg.type} with an empty roles list`
        : null;
    case "server/command":
      return roles.isRoleActive("player@v1") && isJsonObject(payload.player)
        ? playerCommandViolation(payload.player, roles.playerCommands)
        : null;
    case "server/state":
      if (
        roles.isRoleActive("controller@v1") &&
        isJsonObject(payload.controller) &&
        outside(payload.controller.volume, 0, 100)
      ) {
        return "a controller state volume outside 0-100";
      }
      return roles.isRoleActive("metadata@v1") && isJsonObject(payload.metadata)
        ? metadataStateViolation(payload.metadata)
        : null;
  }
  return null;
}

function serverHelloViolation(hello: Payload): string | null {
  if (overBytes(hello.name, 64)) return "a server/hello name over 64 bytes";
  const languages = hello.languages;
  if (Array.isArray(languages)) {
    if (languages.length < 1 || languages.length > 8) {
      return "a server/hello languages list without 1-8 tags";
    }
    if (languages.some((tag) => overBytes(tag, 35))) {
      return "a server/hello language tag over 35 bytes";
    }
  }
  return null;
}

function groupUpdateViolation(group: Payload): string | null {
  if (
    group.group_id !== undefined &&
    !(
      typeof group.group_id === "string" &&
      BASE64URL_32_BYTES.test(group.group_id)
    )
  ) {
    return "a group/update group_id that is not 43 base64url characters";
  }
  if (overBytes(group.group_name, 64)) {
    return "a group/update group_name over 64 bytes";
  }
  return null;
}

/** Describes why the client can't play the format of a stream/start, or returns null. */
export function streamFormatViolation(
  player: Payload,
  supportedFormats: readonly SupportedFormat[],
): string | null {
  const { codec, sample_rate, channels, bit_depth } = player;
  const format = { codec, sample_rate, channels, bit_depth };
  if (!findSupportedFormat(supportedFormats, format)) {
    return `a stream/start format this client did not offer (${JSON.stringify(format)})`;
  }
  if (codec === "flac" && !isFlacHeaderFor(player)) {
    return "a stream/start FLAC codec_header that is not a 42-byte header for its format";
  }
  return null;
}

function isFlacHeaderFor(player: Payload): boolean {
  if (typeof player.codec_header !== "string") return false;
  let header: Uint8Array;
  try {
    header = Uint8Array.from(atob(player.codec_header), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  if (header.length !== FLAC_HEADER_BYTES) return false;
  const view = new DataView(header.buffer);
  // The top bit of the block header only says whether more metadata follows.
  const blockHeader = view.getUint32(4) & 0x7fffffff;
  // 20 bits of sample rate, 3 of channels - 1 and 5 of bit depth - 1.
  const format = view.getUint32(18);
  return (
    view.getUint32(0) === FLAC_MARKER &&
    blockHeader === FLAC_HEADER_BYTES - 8 &&
    format >>> 12 === player.sample_rate &&
    ((format >>> 9) & 0x07) + 1 === player.channels &&
    ((format >>> 4) & 0x1f) + 1 === player.bit_depth
  );
}

// Commands absent from supported_commands are ignored, so their fields stay unchecked.
function playerCommandViolation(
  player: Payload,
  supportedCommands: readonly string[],
): string | null {
  if (!supportedCommands.includes(player.command as string)) return null;
  if (player.command === "volume" && outside(player.volume, 0, 100)) {
    return "a player volume command outside 0-100";
  }
  if (
    player.command === "set_output_delay" &&
    outside(player.output_delay_ms, 0, 5000)
  ) {
    return "a player set_output_delay command outside 0-5000 ms";
  }
  return null;
}

function metadataStateViolation(metadata: Payload): string | null {
  for (const field of ["title", "artist", "album_artist", "album"]) {
    if (overBytes(metadata[field], 255)) {
      return `a metadata ${field} over 255 bytes`;
    }
  }
  if (overBytes(metadata.artwork_url, 2048)) {
    return "a metadata artwork_url over 2048 bytes";
  }
  if (typeof metadata.track === "number" && metadata.track < 1) {
    return "a metadata track number below 1";
  }
  return null;
}
