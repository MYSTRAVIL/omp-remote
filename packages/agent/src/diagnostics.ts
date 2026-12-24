import type { FrameRejection, NoticeReason } from "@omp-remote/protocol";
import type { SecretAclFailure } from "@omp-remote/protocol/ipc";
import type { SpawnFallback, SpawnRoute } from "./spawn";

export type ControlAction =
  | "prompt"
  | "interrupt"
  | "interactionReply"
  | "serviceTier"
  | "setModel"
  | "setThinkingLevel"
  | "compact"
  | "closeSession"
  | "setMode"
  | "renameSession"
  | "cancelJob"
  | "rewindTo"
  | "rewindCancel"
  | "treeFetch"
  | "resourceInit"
  | "resourceChunk"
  | "resourceAbort"
  | "agentChat";
export type ControlRoute =
  | "ipc-prompt-control"
  | "ipc-feed"
  | "collab"
  | "none";

/**
 * Why a client line was dropped. `invalid-json` / `invalid-frame`: a line the
 * host could not parse, or a frame no phone may send. `unknown-route`: a line
 * on a route the uplink serves no device on: another machine's, or a bare
 * machineId from a web that predates devices. `unknown-device`: a line from a
 * device the pairing store does not trust. The rest are why a device's sealed
 * channel dropped a line: not an envelope (`malformed`), failed
 * authentication (`auth-failed`), seen before (`replayed`), bound to an epoch
 * of this host that is gone (`stale-epoch`), or from a device instance it has
 * no handshake with (`unknown-peer`). Codes only: never plaintext, epochs or
 * device tags.
 */
const CLIENT_FRAME_REJECT_CODES = [
  "invalid-json",
  "invalid-frame",
  "malformed",
  "auth-failed",
  "replayed",
  "stale-epoch",
  "unknown-peer",
  "unknown-route",
  "unknown-device",
] as const;
export type ClientFrameRejectCode = (typeof CLIENT_FRAME_REJECT_CODES)[number];

/** Why the host-agent could not start; `startAgent` logs it and throws. */
export type AgentStartFailure =
  | "configuration-invalid"
  | "secret-unavailable"
  | "service-start-failed"
  | "uplink-start-failed"
  /** Another process already owns the IPC endpoint (squatter or a second
   *  agent); running without it would leave bridges unattached. */
  | "ipc-endpoint-in-use"
  /** `OMP_REMOTE_IPC_PATH` is no path the agent can listen on (Windows:
   *  not `\\.\pipe\<name>`). */
  | "ipc-path-invalid";

export type AgentDiagnostic =
  | {
      event: "agent_listening";
      devClientPort?: number;
      /** The agent's build (`build.ts`), when known (`omp-remote doctor` reads it). */
      build?: string;
      version?: string;
    }
  | {
      event: "agent_start_failed";
      code: AgentStartFailure;
      /** The caught error's message; {@link scrubDetail} runs over it before it is logged. */
      detail?: string;
    }
  /** `agent-status.json` could not be written; `doctor` falls back to the log. */
  | { event: "agent_status_failed"; code: "save-failed" }
  /** A per-install secret file could not be made owner-only (Windows ACL). */
  | { event: "secret_acl_failed"; code: SecretAclFailure }
  | {
      /** `ipc_session_parked`: a second live omp's prompt-control bridge for
       *  a session another process's bridge holds; it waits, connected and
       *  unused, until the holder goes. */
      event:
        | "ipc_session_connected"
        | "ipc_session_disconnected"
        | "ipc_session_parked";
      sessionId: string;
      role: "feed" | "prompt-control";
    }
  | {
      event: "ipc_session_rejected";
      /** `authentication-failed`: wrong token (handshake proof or plain hello);
       *  `handshake-invalid`: a malformed handshake. */
      code: "authentication-failed" | "handshake-invalid";
    }
  | ({
      /** A line from a session's bridge was no frame this agent knows; it was
       *  skipped and the link kept. Names the frame type and field, never a
       *  value. Once per type and field for each connection. With code
       *  `line-too-long`: the bridge's line passed the link's limit and the
       *  link was closed, or, when it has a `type`, a frame to the bridge was
       *  too long to send and was skipped. */
      event: "ipc_frame_skipped";
      /** Absent before the bridge's hello. */
      sessionId?: string;
    } & FrameRejection)
  | {
      /** A bridge proved the token the `ipc-token` file holds now, which is
       *  not the one this agent started with: something rewrote the file while
       *  the agent ran. Both stay admitted until the agent restarts. Once per
       *  rewritten token. */
      event: "ipc_token_reloaded";
    }
  | { event: "client_connected" | "client_disconnected" }
  | { event: "client_frame_rejected"; code: ClientFrameRejectCode }
  | {
      /**
       * Rejections on one uplink connection past the first of each code, which
       * alone is reported as `client_frame_rejected`: a relay can send any
       * number of bad lines, so the rest are counted per code and reported
       * once, when the connection closes.
       */
      event: "client_frame_rejections_suppressed";
      suppressedCount: Partial<Record<ClientFrameRejectCode, number>>;
    }
  | {
      event: "collab_session_registered" | "collab_session_deregistered";
      sessionId: string;
    }
  | {
      event: "control_outcome";
      action: ControlAction;
      sessionId: string;
      mode?: "steer" | "followUp" | "aside";
      route: ControlRoute;
      /** `duplicate`: a resent prompt omp already has, not handed over again,
       *  or a control frame sent again under a `clientId` the host already
       *  acted on: acked again, not acted on. */
      outcome: "forwarded" | "rejected" | "duplicate";
      execution: "unconfirmed";
      code?:
        | "prompt-control-unavailable"
        | "close-unsupported"
        | "unsupported"
        | "session-not-found";
    }
  | {
      event: "session_spawned";
      machineId: string;
      /** `refused`: a resume of a session another omp holds; `code` is the
       *  `spawnError` the phone got. */
      outcome: "launched" | "failed" | "refused";
      code?: string;
      /** A launched spawn: where omp opened. */
      route?: SpawnRoute;
      /** A VS Code spawn that opened in the terminal: why. */
      fallback?: SpawnFallback;
    }
  /** omp's session store could not be listed for a phone's history request;
   *  the phone was answered with no entries. */
  | { event: "history_failed"; code: "list-failed" }
  /** `omp usage --json` failed or printed something unreadable; the phone
   *  keeps the last good reading, marked with the error. */
  | { event: "usage_failed"; code: "omp-usage-failed" }
  | { event: "uplink_started" | "uplink_stopped"; machineId: string }
  | {
      event: "uplink_connected";
      machineId: string;
      reconnected: boolean;
    }
  | {
      event: "uplink_reconnect_scheduled";
      machineId: string;
      retryDelayMs: number;
      code: "transport-closed";
    }
  | {
      /** The connected backlog passed `MAX_CONNECTED_BACKLOG`: the uplink closed
       *  the socket so the reconnect replays full state instead of trimming. */
      event: "uplink_backlog_overflow";
      machineId: string;
      backlog: number;
    }
  | {
      /** A keepalive ping went unanswered past the pong deadline: the socket
       *  was half-open, so the uplink dropped it and redials. */
      event: "uplink_pong_timeout";
      machineId: string;
    }
  | {
      /** `agent-token` now holds another token (a re-pair renewed it): the
       *  uplink left its socket and dials with the new one. */
      event: "uplink_token_renewed";
      machineId: string;
    }
  | {
      /** Transient frames the bounded queue evicted while the link was down,
       *  reported once on the next open. */
      event: "uplink_frames_dropped";
      machineId: string;
      dropped: number;
    }
  /** `agent-token-not-found`: the machine has not joined (no `agent-token`);
   *  `pairing-not-found`: no paired device to bridge to. */
  | {
      event: "uplink_not_started";
      code: "agent-token-not-found" | "pairing-not-found";
    }
  | {
      /**
       * The devices the uplink serves: how many the pairing store trusts, and
       * the tags of those added and removed since the last report (every one
       * at start). Tags only, never keys.
       */
      event: "uplink_devices";
      devices: number;
      added: readonly string[];
      removed: readonly string[];
    }
  | {
      /** `pairing.json` changed but could not be read or parsed: the uplink
       *  keeps serving the devices it had. */
      event: "uplink_devices_failed";
      code: "load-failed";
    }
  | {
      /**
       * The config still named `agent.phoneId`, from when an agent served one
       * phone: the pairing store was pruned to the device that rule served
       * (`removed` others), and `phoneId` was dropped from `config.json`.
       */
      event: "uplink_phone_migrated";
      removed: number;
    }
  | { event: "collab_discovery_started" | "collab_discovery_stopped" }
  | {
      event: "collab_discovery_failed";
      code: "list-failed" | "refresh-failed";
    }
  | { event: "collab_discovery_recovered"; suppressedCount: number }
  | {
      event: "collab_attach_failed";
      sessionId: string;
      code: "attach-failed";
    }
  | {
      event: "collab_session_opened";
      sessionId: string;
    }
  | {
      event: "collab_session_closed";
      sessionId: string;
      code: "transport-closed" | "decrypt-failed" | "controller-stopped";
    }
  | {
      /** The host shed the guest, which fell behind (omp 18.18.7+).
       *  `rejoin`: it said `hello` again; `rejoined`: the welcome came;
       *  `deferred`: past omp's auto-rejoin budget, it left the room until
       *  the budget has room again. */
      event: "collab_session_resync";
      sessionId: string;
      code: "rejoin" | "rejoined" | "deferred";
    }
  | {
      /** The session left. `process-died`: its omp ended without a goodbye
       *  while its run was open. */
      event: "collab_session_detached";
      sessionId: string;
      code: "not-discovered" | "process-died";
    }
  | {
      /** A room's frame, or one session entry in it, had a shape this agent
       *  does not know and was left out: the phone misses it. Names its type
       *  and the field, never a value. Reported once per part, type and field
       *  for each session. */
      event: "collab_frame_skipped";
      sessionId: string;
      part: "frame" | "entry";
      type?: string;
      problem?: string;
    }
  | {
      /** The room did not take the guest's first hello. */
      event: "collab_join_failed";
      sessionId: string;
      code: "no-welcome" | "refused" | "protocol-mismatch";
    }
  | {
      event: "collab_not_started";
      code: "unsupported-omp" | "setup-failed";
    }
  | {
      /** The loopback Collab relay listens on 127.0.0.1:`port`. */
      event: "collab_relay_listening";
      port: number;
    }
  | {
      /** The loopback Collab relay could not listen; omp sessions pointed at
       *  it cannot share their rooms until the agent restarts. */
      event: "collab_relay_failed";
      code: "port-in-use" | "listen-failed";
    }
  | { event: "log_rotation_failed"; code: "io-failed" }
  | {
      /** A session needs the user, who has been away from this machine long
       *  enough (or whose presence is unknown): its sealed notice was handed
       *  to the aggregator to push. Whether a push service took it, or a
       *  device showed it, only the aggregator's log and the device know. */
      event: "notify_push_requested";
      sessionId: string;
      reason: NoticeReason;
      /** The device tags the notice was sealed for. */
      devices: readonly string[];
    }
  | {
      /** A session needs the user, who is at this machine: the push waits
       *  until they have been away `awaySec`, and is dropped if the need is
       *  answered first. Reported once per need. */
      event: "notify_push_deferred";
      sessionId: string;
      reason: NoticeReason;
      code: "user-present";
      awaySec: number;
    }
  | {
      /** The need a pushed notice showed was answered, or its session ended:
       *  a clear for it was handed to the aggregator to push. */
      event: "notify_push_clear_requested";
      sessionId: string;
      /** The device tags the clear was sealed for: every device that did not
       *  close the notice itself. */
      devices: readonly string[];
    }
  | {
      /** The phone had the session on screen, which closed its notice there:
       *  no clear is pushed for it, nor its need again. */
      event: "notify_push_seen";
      sessionId: string;
      /** The device tag that had the session on screen. */
      device: string;
    }
  | {
      /** The user had the session's wait in front of them at the desk: it is
       *  not pushed, and a notice already sent is cleared. */
      event: "notify_push_desk_seen";
      sessionId: string;
      reason: NoticeReason;
    }
  | {
      /** A notice could not be sealed, or was too long to send even cut down. */
      event: "notify_push_failed";
      sessionId: string;
      code: "seal-failed" | "too-large";
    }
  /** The phone changed how long the user must be away before a push. */
  | { event: "notify_policy_set"; awaySec: number }
  /** The persisted notify policy could not be read (the default applies) or
   *  saved (it applies until the agent restarts). */
  | { event: "notify_policy_failed"; code: "load-failed" | "save-failed" }
  /** The notifier's persisted notice state could not be read (it starts
   *  empty) or saved (a restart forgets what the phone was sent). */
  | { event: "notify_state_failed"; code: "load-failed" | "save-failed" }
  /** The persisted model names could not be read (they start empty) or
   *  saved (a restart forgets the new ones). */
  | { event: "model_names_failed"; code: "load-failed" | "save-failed" };

export type AgentDiagnosticSink = (event: AgentDiagnostic) => void;

export const noAgentDiagnostic: AgentDiagnosticSink = () => {};

export type DiagnosticLevel = "info" | "warn";
type DiagnosticComponent =
  | "host"
  | "host.ipc"
  | "host.client"
  | "host.control"
  | "host.uplink"
  | "host.collab"
  | "host.log"
  | "host.notify";

/** The longest error detail a diagnostic carries. */
const DETAIL_MAX = 300;

/**
 * An error message made fit for the log: one line, at most {@link DETAIL_MAX}
 * characters, with what could be a secret replaced by `[redacted]`: a bearer
 * token, a `token=`/`secret=`/`key=`/`sig=`/`password=` value, a URL's
 * fragment (a Collab room link's key) and any run of 32 or more base64url
 * characters (the shape of every omp-remote secret).
 */
export function scrubDetail(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\b(bearer) +[^ ]+/gi, "$1 [redacted]")
    .replace(
      /((?:^|[?&;# ])(?:token|secret|key|sig|password|auth)[a-z_]*=)[^&;# ]*/gi,
      "$1[redacted]",
    )
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^ #]*)#[^ ]*/gi, "$1#[redacted]")
    .replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]")
    .trim()
    .slice(0, DETAIL_MAX);
}

function base(
  event: AgentDiagnostic["event"],
  component: DiagnosticComponent,
  level: DiagnosticLevel,
  now: Date,
): Record<string, unknown> {
  return {
    timestamp: now.toISOString(),
    level,
    component,
    event,
  };
}

/** `warn` for an event that something is wrong, else `info`. */
export function levelOf(event: AgentDiagnostic): DiagnosticLevel {
  switch (event.event) {
    case "agent_start_failed":
    case "agent_status_failed":
    case "secret_acl_failed":
    case "ipc_session_rejected":
    case "ipc_frame_skipped":
    case "ipc_token_reloaded":
    case "client_frame_rejected":
    case "client_frame_rejections_suppressed":
    case "uplink_reconnect_scheduled":
    case "uplink_backlog_overflow":
    case "uplink_pong_timeout":
    case "uplink_frames_dropped":
    case "uplink_not_started":
    case "uplink_devices_failed":
    case "collab_discovery_failed":
    case "collab_attach_failed":
    case "collab_frame_skipped":
    case "collab_join_failed":
    case "collab_not_started":
    case "collab_relay_failed":
    case "log_rotation_failed":
    case "notify_push_failed":
    case "notify_policy_failed":
    case "notify_state_failed":
    case "model_names_failed":
    case "history_failed":
    case "usage_failed":
      return "warn";
    case "control_outcome":
      return event.outcome === "rejected" ? "warn" : "info";
    case "collab_session_resync":
      return event.code === "deferred" ? "warn" : "info";
    case "collab_session_detached":
      return event.code === "process-died" ? "warn" : "info";
    case "session_spawned":
      return event.outcome === "failed" || event.fallback !== undefined
        ? "warn"
        : "info";
    default:
      return "info";
  }
}

export function formatAgentDiagnostic(
  event: AgentDiagnostic,
  now = new Date(),
): string {
  const level = levelOf(event);
  switch (event.event) {
    case "agent_listening":
      return JSON.stringify({
        ...base(event.event, "host", level, now),
        ...(event.devClientPort === undefined
          ? {}
          : { devClientPort: event.devClientPort }),
        ...(event.build === undefined ? {} : { build: event.build }),
        ...(event.version === undefined ? {} : { version: event.version }),
      });
    case "agent_start_failed":
      return JSON.stringify({
        ...base(event.event, "host", level, now),
        code: event.code,
        ...(typeof event.detail === "string"
          ? { detail: scrubDetail(event.detail) }
          : {}),
      });
    case "agent_status_failed":
    case "secret_acl_failed":
      return JSON.stringify({
        ...base(event.event, "host", level, now),
        code: event.code,
      });
    case "ipc_session_connected":
    case "ipc_session_disconnected":
    case "ipc_session_parked":
      return JSON.stringify({
        ...base(event.event, "host.ipc", level, now),
        sessionId: event.sessionId,
        role: event.role,
      });
    case "ipc_frame_skipped":
      return JSON.stringify({
        ...base(event.event, "host.ipc", level, now),
        ...(event.sessionId === undefined
          ? {}
          : { sessionId: event.sessionId }),
        code: event.code,
        ...(event.type === undefined ? {} : { type: event.type }),
        ...(event.problem === undefined ? {} : { problem: event.problem }),
      });
    case "ipc_session_rejected":
      return JSON.stringify({
        ...base(event.event, "host.ipc", level, now),
        code: event.code,
      });
    case "client_connected":
    case "client_disconnected":
      return JSON.stringify(base(event.event, "host.client", level, now));
    case "ipc_token_reloaded":
      return JSON.stringify(base(event.event, "host.ipc", level, now));
    case "client_frame_rejected":
      return JSON.stringify({
        ...base(event.event, "host.client", level, now),
        code: event.code,
      });
    case "client_frame_rejections_suppressed": {
      // Known codes only, so the line carries counts and nothing else.
      const suppressedCount: Partial<Record<ClientFrameRejectCode, number>> =
        {};
      for (const code of CLIENT_FRAME_REJECT_CODES) {
        const count = event.suppressedCount[code];
        if (count !== undefined) suppressedCount[code] = count;
      }
      return JSON.stringify({
        ...base(event.event, "host.client", level, now),
        suppressedCount,
      });
    }
    case "collab_session_registered":
    case "collab_session_deregistered":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        sessionId: event.sessionId,
      });
    case "control_outcome": {
      const record = {
        ...base(event.event, "host.control", level, now),
        action: event.action,
        sessionId: event.sessionId,
        ...(event.mode === undefined ? {} : { mode: event.mode }),
        route: event.route,
        outcome: event.outcome,
        execution: event.execution,
        ...(event.code === undefined ? {} : { code: event.code }),
      };
      return JSON.stringify(record);
    }
    case "session_spawned": {
      const record = {
        ...base(event.event, "host.control", level, now),
        machineId: event.machineId,
        outcome: event.outcome,
        ...(event.code === undefined ? {} : { code: event.code }),
        ...(event.route === undefined ? {} : { route: event.route }),
        ...(event.fallback === undefined ? {} : { fallback: event.fallback }),
      };
      return JSON.stringify(record);
    }
    case "history_failed":
    case "usage_failed":
      return JSON.stringify({
        ...base(event.event, "host.client", level, now),
        code: event.code,
      });
    case "uplink_started":
    case "uplink_stopped":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        machineId: event.machineId,
      });
    case "uplink_connected":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        machineId: event.machineId,
        reconnected: event.reconnected,
      });
    case "uplink_reconnect_scheduled":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        machineId: event.machineId,
        retryDelayMs: event.retryDelayMs,
        code: event.code,
      });
    case "uplink_backlog_overflow":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        machineId: event.machineId,
        backlog: event.backlog,
      });
    case "uplink_pong_timeout":
    case "uplink_token_renewed":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        machineId: event.machineId,
      });
    case "uplink_frames_dropped":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        machineId: event.machineId,
        dropped: event.dropped,
      });
    case "uplink_not_started":
    case "uplink_devices_failed":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        code: event.code,
      });
    case "uplink_devices":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        devices: event.devices,
        added: event.added,
        removed: event.removed,
      });
    case "uplink_phone_migrated":
      return JSON.stringify({
        ...base(event.event, "host.uplink", level, now),
        removed: event.removed,
      });
    case "collab_discovery_started":
    case "collab_discovery_stopped":
      return JSON.stringify(base(event.event, "host.collab", level, now));
    case "collab_discovery_failed":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        code: event.code,
      });
    case "collab_discovery_recovered":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        suppressedCount: event.suppressedCount,
      });
    case "collab_attach_failed":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        sessionId: event.sessionId,
        code: event.code,
      });
    case "collab_session_opened":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        sessionId: event.sessionId,
      });
    case "collab_frame_skipped":
      // The room's omp chose these names: made fit for the log.
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        sessionId: event.sessionId,
        part: event.part,
        ...(event.type === undefined ? {} : { type: scrubDetail(event.type) }),
        ...(event.problem === undefined
          ? {}
          : { problem: scrubDetail(event.problem) }),
      });
    case "collab_join_failed":
    case "collab_session_closed":
    case "collab_session_detached":
    case "collab_session_resync":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        sessionId: event.sessionId,
        code: event.code,
      });
    case "collab_not_started":
    case "collab_relay_failed":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        code: event.code,
      });
    case "collab_relay_listening":
      return JSON.stringify({
        ...base(event.event, "host.collab", level, now),
        port: event.port,
      });
    case "log_rotation_failed":
      return JSON.stringify({
        ...base(event.event, "host.log", level, now),
        code: event.code,
      });
    case "notify_push_requested":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        sessionId: event.sessionId,
        reason: event.reason,
        devices: event.devices,
      });
    case "notify_push_desk_seen":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        sessionId: event.sessionId,
        reason: event.reason,
      });
    case "notify_push_deferred":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        sessionId: event.sessionId,
        reason: event.reason,
        code: event.code,
        awaySec: event.awaySec,
      });
    case "notify_push_clear_requested":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        sessionId: event.sessionId,
        devices: event.devices,
      });
    case "notify_push_seen":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        sessionId: event.sessionId,
        device: event.device,
      });
    case "notify_push_failed":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        sessionId: event.sessionId,
        code: event.code,
      });
    case "notify_policy_set":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        awaySec: event.awaySec,
      });
    case "notify_policy_failed":
    case "notify_state_failed":
      return JSON.stringify({
        ...base(event.event, "host.notify", level, now),
        code: event.code,
      });
    case "model_names_failed":
      return JSON.stringify({
        ...base(event.event, "host", level, now),
        code: event.code,
      });
  }
}

export const consoleAgentDiagnostic: AgentDiagnosticSink = (event) => {
  try {
    const line = formatAgentDiagnostic(event);
    if (levelOf(event) === "warn") console.error(line);
    else console.log(line);
  } catch {
    // Operational diagnostics must never affect host availability.
  }
};
