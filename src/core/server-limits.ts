// Range and length limits the spec sets on values the client receives. A value
// outside one is a protocol error, so the client closes the connection.

const utf8 = new TextEncoder();

/** 32 bytes, base64url-encoded without padding. */
export const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

const ROLE_ID_MAX_BYTES = 64;

type Payload = Record<string, unknown>;

export interface ActiveRoles {
  isRoleActive(id: string): boolean;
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
    case "group/update":
      return groupUpdateViolation(payload);
    case "stream/clear":
    case "stream/end":
      return Array.isArray(payload.roles) && payload.roles.length === 0
        ? `a ${msg.type} with an empty roles list`
        : null;
    case "server/command":
      return roles.isRoleActive("player@v1") && isJsonObject(payload.player)
        ? playerCommandViolation(payload.player, roles.playerCommands)
        : null;
  }
  return null;
}

function groupUpdateViolation(group: Payload): string | null {
  if (
    typeof group.group_id === "string" &&
    !BASE64URL_32_BYTES.test(group.group_id)
  ) {
    return "a group/update group_id that is not 43 base64url characters";
  }
  return null;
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
