import type {
  ControlFrame,
  DownlinkFrame,
  SessionTreeFrame,
} from "@omp-remote/protocol";
import { randomId } from "./ids";
import type { AppStore } from "./store";

/** Where a move goes: a transcript row (a user message) or a tree entry. */
export type RewindTarget = Extract<ControlFrame, { t: "rewindTo" }>["target"];

/** One entry of a session's tree, as its bridge lists it. */
export type TreeNode = SessionTreeFrame["nodes"][number];

/** This phone's last move of a session (`rewindTo`) and how far it is. */
export interface Rewind {
  readonly clientId: string;
  readonly target: RewindTarget;
  /** The model first summarizes the branch the session leaves. */
  readonly summarize: boolean;
  /** `cancelling`: `rewindCancel` went out. `cancelled`: the session stayed
   *  where it was, as asked. `failed`: it did not move, or never answered. */
  readonly status: "moving" | "cancelling" | "cancelled" | "failed";
  /** Why it failed. */
  readonly error?: string;
}

/** A move of this phone the session made, until the open view takes it in. */
export interface Rewound {
  readonly clientId: string;
  /** The user message moved to, for the composer. */
  readonly draft?: string;
}

/** A session's tree as this phone fetched it last. */
export type TreeFetch =
  | {
      readonly state: "pending";
      /** The fetch out; undefined once its link was lost: ask again. */
      readonly asked: string | undefined;
    }
  | {
      readonly state: "ready";
      readonly nodes: readonly TreeNode[];
      readonly leaf: string | null;
      readonly truncated: boolean;
    }
  | { readonly state: "error"; readonly error: string };

/** A move waits for its answer. */
export function rewindPending(rewind: Rewind | undefined): boolean {
  return rewind?.status === "moving" || rewind?.status === "cancelling";
}

/** How long a move or a tree may take to answer once the host has the request. */
export const REWIND_ANSWER_MS = 20_000;
/** The same for a move whose branch a model summarizes first. */
export const SUMMARY_ANSWER_MS = 300_000;

export const REWIND_NOT_SENT =
  "Not sent, so the session did not move. Check the connection and try again.";
export const REWIND_NO_ANSWER =
  "The session did not say whether it moved. The conversation shows where it is.";
export const TREE_NOT_SENT = "This session's machine is not connected.";
export const TREE_NO_ANSWER = "The session did not answer.";

export interface RewindDeps {
  readonly store: AppStore;
  /** Hand a control frame to the link: true once the host has it. Undefined
   *  when the link cannot take it. */
  control(sessionId: string, frame: ControlFrame): Promise<boolean> | undefined;
  /** Send a read; false without a channel to the session's machine. */
  read(sessionId: string, frame: DownlinkFrame): boolean;
  schedule(run: () => void, ms: number): () => void;
}

/** What the session view asks for a move and the tree (`ControlHandlers`). */
export interface RewindHandlers {
  /** Move the session to `target`; nothing while another move waits. `stop`:
   *  the user agreed that the running work stops. */
  onRewind(
    sessionId: string,
    target: RewindTarget,
    options: { stop: boolean; summarize: boolean },
  ): Promise<void>;
  /** Give up a move that still summarizes; the session stays where it is. */
  onRewindCancel(sessionId: string): Promise<void>;
  /** The view took in `TranscriptState.rewound`. */
  onRewoundTaken(sessionId: string): void;
  /** Ask for the session's tree; nothing while a fetch is out. */
  onTreeFetch(sessionId: string): void;
}

/** The app's rewind handlers over its store and its link. Each wait ends: on
 *  the answer, when the link gives the frame up, or after its time. */
export function rewindHandlers(deps: RewindDeps): RewindHandlers {
  const { store } = deps;
  return {
    async onRewind(sessionId, target, { stop, summarize }) {
      const clientId = randomId();
      const rewind = { clientId, target, summarize, status: "moving" as const };
      if (!store.beginRewind(sessionId, rewind)) return;
      const taken = await deps.control(sessionId, {
        t: "rewindTo",
        sessionId,
        target,
        ...(summarize ? { summarize } : {}),
        ...(stop ? { stop } : {}),
        clientId,
      });
      if (taken !== true) {
        store.failRewind(sessionId, clientId, REWIND_NOT_SENT);
        return;
      }
      deps.schedule(
        () => store.failRewind(sessionId, clientId, REWIND_NO_ANSWER),
        summarize ? SUMMARY_ANSWER_MS : REWIND_ANSWER_MS,
      );
    },
    async onRewindCancel(sessionId) {
      const clientId = store.beginRewindCancel(sessionId);
      if (clientId === undefined) return;
      const taken = await deps.control(sessionId, {
        t: "rewindCancel",
        sessionId,
        clientId: randomId(),
      });
      if (taken !== true) {
        // The summary goes on: Cancel can be tapped again.
        store.failRewindCancel(sessionId, clientId);
        return;
      }
      deps.schedule(
        () => store.failRewind(sessionId, clientId, REWIND_NO_ANSWER),
        REWIND_ANSWER_MS,
      );
    },
    onRewoundTaken: (sessionId) => store.takeRewound(sessionId),
    onTreeFetch(sessionId) {
      const clientId = randomId();
      if (!store.claimTreeFetch(sessionId, clientId)) return;
      if (!deps.read(sessionId, { t: "treeFetch", sessionId, clientId })) {
        store.failTreeFetch(sessionId, clientId, TREE_NOT_SENT);
        return;
      }
      deps.schedule(
        () => store.failTreeFetch(sessionId, clientId, TREE_NO_ANSWER),
        REWIND_ANSWER_MS,
      );
    },
  };
}

/** What a move stops in a session, as this phone knows it. */
export interface SessionWork {
  /** A turn runs, or waits to retry a failed request. */
  readonly turn: boolean;
  readonly compacting: boolean;
  /** Background jobs running. */
  readonly jobs: number;
  /** Messages omp has queued. The phone knows only those sent from here. */
  readonly queued: number;
}

function count(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/** What a move stops, in one sentence; "" for an idle session. */
export function stopsText(work: SessionWork): string {
  const stops = [
    ...(work.turn ? ["the running turn"] : []),
    ...(work.compacting ? ["the compaction"] : []),
    ...(work.jobs > 0 ? [count(work.jobs, "background job")] : []),
  ];
  const listed =
    stops.length > 1
      ? `${stops.slice(0, -1).join(", ")} and ${stops.at(-1)}`
      : stops[0];
  const drops =
    work.queued > 0 ? `drops ${count(work.queued, "queued message")}` : "";
  if (listed === undefined) return drops && `This ${drops}.`;
  return `This stops ${listed}${drops && `, and ${drops}`}.`;
}
