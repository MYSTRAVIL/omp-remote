import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
} from "@oh-my-pi/pi-coding-agent";

/**
 * omp's own session object for the session `ctx` belongs to, or undefined for
 * an omp without these exports, a subagent, or a guest's copy of a session
 * another omp hosts. omp injects its exports as `pi.pi`, and its agent
 * registry holds the session. What the caller needs of it an older omp may
 * lack, whatever the types say.
 */
export function ompSession(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): AgentSession | undefined {
  const omp: Partial<ExtensionAPI["pi"]> | undefined = pi.pi;
  if (!omp?.AgentRegistry || !omp.AgentSession || !omp.MAIN_AGENT_ID)
    return undefined;
  const session = omp.AgentRegistry.global().get(omp.MAIN_AGENT_ID)?.session;
  return session instanceof omp.AgentSession &&
    session.sessionManager === ctx.sessionManager &&
    !session.isCollabReplica
    ? session
    : undefined;
}

/** How omp's registry names the user among the ones an agent is blocked on
 *  (`USER_AWAIT_ID`, `registry/agent-awaits.ts`). */
const USER = "@user";

/** The dialogs omp waits for the user in, of its agent and its subagents: its
 *  registry holds a block on the user while one is open. */
export interface UserWaits {
  waiting(): boolean;
  /** Runs `listener` on each change; returns the unsubscribe function. */
  onChange(listener: () => void): () => void;
}

/** Undefined on an omp whose registry does not say (before 19.8). */
export function userWaits(pi: ExtensionAPI): UserWaits | undefined {
  const omp: Partial<ExtensionAPI["pi"]> | undefined = pi.pi;
  const registry = omp?.AgentRegistry?.global();
  const awaits: Partial<NonNullable<typeof registry>["awaits"]> | undefined =
    registry?.awaits;
  if (
    !registry ||
    typeof awaits?.blocksOn !== "function" ||
    typeof awaits.onChange !== "function"
  )
    return undefined;
  const { blocksOn, onChange } = awaits;
  return {
    waiting: () => {
      const now = Date.now();
      return registry
        .list()
        .some(({ id }) => blocksOn.call(awaits, id, USER, now));
    },
    onChange: (listener) => onChange.call(awaits, listener),
  };
}

/** omp's message, as its events, its queue and its conversation hold it. */
export type OmpMessage = MessageEndEvent["message"];

/** What omp holds and has not put into the conversation yet. */
export interface OmpQueue {
  /** Every message queued, set aside, or on its way into a request. */
  messages(): OmpMessage[];
  /** omp may be moving messages between places right now. */
  moving(): boolean;
  /** omp works on a message it was sent: it prepares it, or runs its turn. */
  admitted(): boolean;
  /** `message` is part of the conversation. */
  recorded(message: OmpMessage): boolean;
  /** Runs `listener` on each change; returns the unsubscribe function. */
  onChange(listener: () => void): () => void;
}

/** Undefined on an omp whose queue cannot be read. */
export function ompQueue(
  session: AgentSession | undefined,
): OmpQueue | undefined {
  const agent: Partial<AgentSession["agent"]> | undefined = session?.agent;
  if (
    !session ||
    !agent ||
    typeof agent.peekSteeringQueue !== "function" ||
    typeof agent.peekFollowUpQueue !== "function" ||
    typeof agent.peekUndeliveredQueuedMessages !== "function" ||
    typeof agent.onQueueChange !== "function"
  )
    return undefined;
  const live = session.agent;
  return {
    messages: () => [
      ...live.peekUndeliveredQueuedMessages(),
      ...live.peekSteeringQueue(),
      ...live.peekFollowUpQueue(),
      ...(session.heldQueuedMessages ?? []),
    ],
    moving: () =>
      session.isAborting ||
      session.isCompacting ||
      session.isSessionTransitioning,
    admitted: () => session.hasAdmittedSubmission,
    recorded: (message) => session.messages.includes(message),
    onChange: (listener) => live.onQueueChange(listener),
  };
}
