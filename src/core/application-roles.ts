import type { ApplicationRole, ApplicationRoleSession } from "../types.js";

const ROLE_ID = /^([^@]+)@([^@]+)$/;
// At most 64 bytes of ASCII 0x21-0x7e other than `"` and `\`.
const ROLE_ID_CHARS = /^[!#-[\]-~]{1,64}$/;
const MIN_BINARY_ID = 192;
const MAX_BINARY_ID = 255;
// Every role the spec defines, with the binary message IDs its versions share.
const SPEC_ROLES = new Map<string, [number, number] | null>([
  ["player", [4, 7]],
  ["source", [12, 15]],
  ["controller", null],
  ["metadata", null],
  ["artwork", [8, 11]],
  // The spec allots 16-23, but forbids using 21-23 until it assigns them.
  ["visualizer", [16, 20]],
  ["color", null],
]);
const DEFAULT_CLEARED_FAMILIES = ["player", "visualizer"];
// Families whose streams carry data only while 'playback' is in activities.
const PLAYBACK_FAMILIES = new Set(["player", "visualizer"]);
const NO_CHANGE = { changed: false, addedState: false };

interface ApplicationRoleDeps {
  sendControl(msg: object, role: string): void;
  sendBinary(type: number, data: Uint8Array, role: string): void;
  sendState(): void;
  computeClientTime(serverTimeUs: number): number;
  computeServerTime(clientTimeUs: number): number;
}

interface Activation {
  streamActive: boolean;
  clientStreamOpen: boolean;
}

const familyOf = (id: string): string => id.split("@")[0];

/** Whether the role captures audio, which it may stream only while 'playback' is in activities. */
export const isSourceRole = (id?: string): boolean =>
  id !== undefined && familyOf(id) === "source";

function validate(roles: ApplicationRole[]): void {
  const ids = new Set<string>();
  const binaryOwners = new Map<number, string>();
  for (const role of roles) {
    if (!ROLE_ID_CHARS.test(role.id)) {
      throw new Error(
        `Application role id ${JSON.stringify(role.id)} must be at most 64 bytes of ASCII 0x21-0x7e other than '"' and '\\'`,
      );
    }
    const [, family, version] = ROLE_ID.exec(role.id) ?? [];
    if (
      !family ||
      !(
        family.startsWith("_") ||
        (SPEC_ROLES.has(family) && version.startsWith("_"))
      )
    ) {
      throw new Error(
        `Application role id ${JSON.stringify(role.id)} must be "_<name>@<version>", or "<spec role>@_<version>" with one of the roles ${[...SPEC_ROLES.keys()].join(", ")}`,
      );
    }
    if (ids.has(role.id)) {
      throw new Error(`Application role ${role.id} is listed twice`);
    }
    ids.add(role.id);
    const specIds = SPEC_ROLES.get(family);
    for (const id of role.binaryMessageIds ?? []) {
      const inSpecRange = specIds && id >= specIds[0] && id <= specIds[1];
      if (
        !Number.isInteger(id) ||
        !(inSpecRange || (id >= MIN_BINARY_ID && id <= MAX_BINARY_ID))
      ) {
        const ranges = specIds ? `${specIds[0]}-${specIds[1]} and ` : "";
        throw new RangeError(
          `Application role ${role.id} binary message ID ${id} is outside ${ranges}${MIN_BINARY_ID}-${MAX_BINARY_ID}`,
        );
      }
      const owner = binaryOwners.get(id);
      if (owner !== undefined && owner !== family) {
        throw new Error(
          `Binary message ID ${id} is claimed by both ${owner} and ${family}`,
        );
      }
      binaryOwners.set(id, family);
    }
  }
}

export class ApplicationRoles {
  private roles: ApplicationRole[];
  private builtIns: Set<ApplicationRole>;
  private active = new Map<ApplicationRole, Activation>();
  private serverHello: Record<string, unknown> = {};
  private connection = 0;
  /** Whether 'playback' is in the current activities. */
  playback = false;

  constructor(
    builtIns: ApplicationRole[],
    appRoles: ApplicationRole[],
    private deps: ApplicationRoleDeps,
  ) {
    const builtInFamilies = new Set(builtIns.map((role) => familyOf(role.id)));
    validate(appRoles);
    const isBuiltInVersion = (role: ApplicationRole) =>
      builtInFamilies.has(familyOf(role.id));
    // Custom versions of built-in roles go first, so the server prefers them.
    this.roles = [
      ...appRoles.filter(isBuiltInVersion),
      ...builtIns,
      ...appRoles.filter((role) => !isBuiltInVersion(role)),
    ];
    this.builtIns = new Set(builtIns);
  }

  get supportedRoles(): string[] {
    return this.roles.map((role) => role.id);
  }

  get helloSupport(): Record<string, unknown> {
    return Object.fromEntries(
      this.roles
        .filter((role) => role.support !== undefined)
        .map((role) => [`${role.id}_support`, role.support]),
    );
  }

  /** Reports whether a role was added or removed, and whether an added role reports client/state. */
  applyActivation(
    activeRoles: ReadonlySet<string>,
    playback = this.playback,
  ): {
    changed: boolean;
    addedState: boolean;
  } {
    const connection = this.connection;
    const playbackDropped = this.playback && !playback;
    this.playback = playback;
    const removed = [...this.active].filter(
      ([role]) => !activeRoles.has(role.id),
    );
    // Remove every role first, so no callback can use a removed role.
    for (const [role] of removed) this.active.delete(role);
    if (playbackDropped) {
      for (const [role, activation] of this.active) {
        if (isSourceRole(role.id)) {
          if (activation.clientStreamOpen) {
            activation.clientStreamOpen = false;
            this.deps.sendControl(clientStreamEnd(role), role.id);
          }
          // Called without an open stream too, since a 'start' may be pending.
          call(role, "onStreamEnd", () => role.onStreamEnd?.());
          continue;
        }
        if (!activation.streamActive || !this.isPlaybackRole(role)) continue;
        console.warn(
          `Sendspin: server dropped 'playback' without stream/end for ${role.id}, so the server is non-compliant. Ending the stream.`,
        );
        activation.streamActive = false;
        call(role, "onStreamEnd", () => role.onStreamEnd?.());
      }
    }
    for (const [role, activation] of removed) {
      if (activation.clientStreamOpen && this.connection === connection) {
        this.deps.sendControl(clientStreamEnd(role), role.id);
      }
      call(role, "onDeactivate", () => role.onDeactivate?.());
    }
    if (this.connection !== connection) return NO_CHANGE;
    let changed = removed.length > 0;
    let addedState = false;
    for (const role of this.roles) {
      if (!activeRoles.has(role.id) || this.active.has(role)) continue;
      changed = true;
      const activation = { streamActive: false, clientStreamOpen: false };
      this.active.set(role, activation);
      if (role.getState) addedState = true;
      const session = this.createSession(role, activation);
      call(role, "onActivate", () => role.onActivate?.(session));
      if (this.connection !== connection) return NO_CHANGE;
    }
    return { changed, addedState };
  }

  isActive(family: string): boolean {
    return [...this.active.keys()].some((role) => familyOf(role.id) === family);
  }

  isVersionActive(id: string): boolean {
    return [...this.active.keys()].some((role) => role.id === id);
  }

  /** Deactivate every role without messaging the server, and without calling built-in roles. */
  deactivateAll(): void {
    this.connection++;
    const roles = [...this.active.keys()];
    this.active.clear();
    for (const role of roles) {
      if (this.builtIns.has(role)) continue;
      call(role, "onDeactivate", () => role.onDeactivate?.());
    }
  }

  clientStateObjects(): Record<string, unknown> {
    const objects: Record<string, unknown> = {};
    for (const role of this.active.keys()) {
      if (!role.getState) continue;
      const state = call(role, "getState", () => role.getState?.());
      if (state !== undefined) objects[familyOf(role.id)] = state;
    }
    return objects;
  }

  handleMessage(msg: { type: string; payload?: unknown }): void {
    const payload = (msg.payload ?? {}) as Record<string, unknown>;
    if (msg.type === "server/hello") {
      this.serverHello = payload;
      return;
    }
    const serverTransmittedUs = payload.server_transmitted as number;
    const roles = Array.isArray(payload.roles)
      ? (payload.roles as unknown[])
      : undefined;
    for (const [role, activation] of this.active) {
      const family = familyOf(role.id);
      switch (msg.type) {
        case "server/state":
          if (family in payload) {
            call(role, "onServerState", () =>
              role.onServerState?.(payload[family]),
            );
          }
          break;
        case "server/command":
          if (
            family in payload &&
            (this.playback || !isSourceStart(role, payload[family]))
          ) {
            call(role, "onServerCommand", () =>
              role.onServerCommand?.(payload[family]),
            );
          }
          break;
        case "stream/start":
          if (
            family in payload &&
            (this.playback || !this.isPlaybackRole(role))
          ) {
            const isUpdate = activation.streamActive;
            activation.streamActive = true;
            call(role, "onStreamStart", () =>
              role.onStreamStart?.(
                payload[family],
                isUpdate,
                serverTransmittedUs,
              ),
            );
          }
          break;
        case "stream/clear":
          if ((roles ?? DEFAULT_CLEARED_FAMILIES).includes(family)) {
            call(role, "onStreamClear", () =>
              role.onStreamClear?.(
                serverTransmittedUs,
                payload.from_timestamp as number | undefined,
              ),
            );
          }
          break;
        case "stream/end":
          if (roles ? roles.includes(family) : activation.streamActive) {
            activation.streamActive = false;
            call(role, "onStreamEnd", () => role.onStreamEnd?.());
          }
          break;
      }
    }
  }

  handleBinary(bytes: Uint8Array, receivedAtUs: number): void {
    const id = bytes[0];
    for (const role of this.active.keys()) {
      if (!role.binaryMessageIds?.includes(id)) continue;
      if (!this.playback && this.isPlaybackRole(role)) break;
      call(role, "onBinaryMessage", () =>
        role.onBinaryMessage?.(id, bytes.subarray(1), receivedAtUs),
      );
      break;
    }
  }

  private isPlaybackRole(role: ApplicationRole): boolean {
    return PLAYBACK_FAMILIES.has(familyOf(role.id));
  }

  private createSession(
    role: ApplicationRole,
    activation: Activation,
  ): ApplicationRoleSession {
    const family = familyOf(role.id);
    const deps = this.deps;
    const isActive = () => this.active.get(role) === activation;
    const isSource = isSourceRole(role.id);
    const mayStream = () => isActive() && (!isSource || this.playback);
    return {
      serverSupport: this.serverHello[`${role.id}_support`],
      sendCommand(command) {
        if (!isActive()) return;
        deps.sendControl(
          { type: "client/command", payload: { [family]: command } },
          role.id,
        );
      },
      sendState() {
        if (isActive()) deps.sendState();
      },
      sendBinaryMessage(id, data) {
        if (!role.binaryMessageIds?.includes(id)) {
          throw new RangeError(
            `Binary message ID ${id} is not assigned to ${role.id}`,
          );
        }
        // The server closes the connection on source audio outside a stream.
        if (isSource && !activation.clientStreamOpen) return;
        if (mayStream()) deps.sendBinary(id, data, role.id);
      },
      startClientStream(config) {
        if (!mayStream()) return;
        activation.clientStreamOpen = true;
        deps.sendControl(
          { type: "client-stream/start", payload: { [family]: config } },
          role.id,
        );
      },
      endClientStream() {
        if (!mayStream()) return;
        activation.clientStreamOpen = false;
        deps.sendControl(clientStreamEnd(role), role.id);
      },
      computeClientTime: (serverTimeUs) => deps.computeClientTime(serverTimeUs),
      computeServerTime: (clientTimeUs) => deps.computeServerTime(clientTimeUs),
    };
  }
}

function call<T>(
  role: ApplicationRole,
  hook: string,
  fn: () => T,
): T | undefined {
  try {
    return fn();
  } catch (e) {
    console.error(`Sendspin: role ${role.id} ${hook} threw`, e);
    return undefined;
  }
}

function isSourceStart(role: ApplicationRole, command: unknown): boolean {
  return (
    isSourceRole(role.id) &&
    (command as { command?: unknown } | null)?.command === "start"
  );
}

function clientStreamEnd(role: ApplicationRole): object {
  return {
    type: "client-stream/end",
    payload: { roles: [familyOf(role.id)] },
  };
}
