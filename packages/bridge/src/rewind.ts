import type {
  AgentSession,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeTreeResult,
  SessionEntry,
} from "@oh-my-pi/pi-coding-agent";
import {
  type BranchLeafFrame,
  type RewindToFrame,
  type SessionTreeFrame,
  TREE_NODES_MAX,
  type TreeFetchFrame,
  type TreeNode,
  describeToolCall,
  imageBlocks,
  normalizePromptText,
} from "@omp-remote/protocol";
import { lastClearAt, textOf, userCustomRow, userRowEntry } from "./history";

type OmpSessions = ExtensionContext["sessionManager"];
/** What a `sessionTree` frame says of the tree. */
export type SessionTree = Pick<
  SessionTreeFrame,
  "nodes" | "leaf" | "truncated"
>;

/**
 * omp's own session object for the session `ctx` belongs to, or undefined when
 * the phone cannot rewind it: an omp without these exports or without
 * `abortForRewind` (before 19.4.3), a subagent, or a guest's copy of a session
 * another omp hosts. The extension API gives `navigateTree` to command handlers
 * only; omp injects its exports as `pi.pi`, and its agent registry holds the
 * session, whose extension runner makes the same command context.
 */
export function rewindSession(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): AgentSession | undefined {
  // An older omp may lack any of them, whatever the types say.
  const omp: Partial<ExtensionAPI["pi"]> | undefined = pi.pi;
  if (!omp?.AgentRegistry || !omp.AgentSession || !omp.MAIN_AGENT_ID)
    return undefined;
  const session = omp.AgentRegistry.global().get(omp.MAIN_AGENT_ID)?.session;
  if (
    !(session instanceof omp.AgentSession) ||
    session.sessionManager !== ctx.sessionManager ||
    session.isCollabReplica ||
    typeof session.abortForRewind !== "function" ||
    typeof session.navigateTree !== "function" ||
    typeof session.extensionRunner?.createCommandContext !== "function"
  )
    return undefined;
  return session;
}

/** omp's custom message for a prompt a Collab guest sent. */
const COLLAB_PROMPT_TYPE = "collab-prompt";
/** Most characters of a {@link TreeNode}'s text: one line on a phone. */
const NODE_TEXT_MAX = 120;

/** The first words of `text`, on one line. */
function excerpt(text: string): string {
  // Only the head is looked at: an entry can hold megabytes.
  const line = text
    .slice(0, NODE_TEXT_MAX * 8)
    .replace(/\s+/g, " ")
    .trim();
  return line.length <= NODE_TEXT_MAX
    ? line
    : `${line.slice(0, NODE_TEXT_MAX - 1)}…`;
}

/** The text of a user message of omp's, as the user typed it; undefined for
 *  any other entry. */
function userText(entry: SessionEntry): string | undefined {
  if (entry.type === "message")
    return entry.message.role === "user"
      ? textOf(entry.message.content)
      : undefined;
  if (entry.type !== "custom_message") return undefined;
  if (entry.customType === COLLAB_PROMPT_TYPE && entry.attribution === "user")
    return textOf(entry.content);
  return userCustomRow(entry)?.text;
}

/** What the tree shows of `entry`; undefined for one it leaves out: omp's
 *  bookkeeping, tool results (their call stands for them) and empty rows. */
function describe(
  entry: SessionEntry,
): Pick<TreeNode, "kind" | "text"> | undefined {
  const user = userText(entry);
  if (user !== undefined) {
    // Without the notes that name attached files, unless it is only those.
    const text = excerpt(normalizePromptText(user) || user);
    return { kind: "user", text: text || "Image" };
  }
  switch (entry.type) {
    case "compaction":
      return {
        kind: "compaction",
        text: excerpt(entry.shortSummary ?? entry.summary),
      };
    case "branch_summary":
      // omp marks a turn it discarded with an empty one.
      return entry.summary === ""
        ? undefined
        : { kind: "summary", text: excerpt(entry.summary) };
    case "custom_message": {
      const text = entry.display ? excerpt(textOf(entry.content)) : "";
      return text === "" ? undefined : { kind: "other", text };
    }
    case "message": {
      const { message } = entry;
      if (message.role === "bashExecution")
        return { kind: "other", text: excerpt(`! ${message.command}`) };
      if (message.role !== "assistant") return undefined;
      const text = excerpt(textOf(message.content));
      if (text !== "") return { kind: "assistant", text };
      const call = message.content.find((block) => block.type === "toolCall");
      if (!call) return undefined;
      const card = describeToolCall(call.name, call.arguments, call.intent);
      return {
        kind: "tool",
        text: excerpt(`${card.name} ${card.argument}`),
      };
    }
    default:
      return undefined;
  }
}

/** Whether a `/clear` emptied the conversation after omp wrote `entry`: the
 *  phone and the host-agent drop such rows by their time, on any branch. */
function clearedAway(
  entry: SessionEntry,
  cleared: number | undefined,
): boolean {
  return cleared !== undefined && Date.parse(entry.timestamp) <= cleared;
}

/**
 * The session's conversation as a tree, parents first: every entry a phone
 * could go to, linked past the ones left out. Entries from before the last
 * `/clear` are left out, since their rows would not show.
 */
export function sessionTree(
  manager: Pick<OmpSessions, "getEntries" | "getLeafId" | "getLabel">,
): SessionTree {
  const entries = manager.getEntries();
  const cleared = lastClearAt(entries);
  /** Each entry's nearest listed entry, itself or an ancestor. */
  const nearest = new Map<string, string>();
  let nodes: TreeNode[] = [];
  for (const entry of entries) {
    const parentId =
      entry.parentId === null ? undefined : nearest.get(entry.parentId);
    const shown = clearedAway(entry, cleared) ? undefined : describe(entry);
    if (shown === undefined) {
      if (parentId !== undefined) nearest.set(entry.id, parentId);
      continue;
    }
    nearest.set(entry.id, entry.id);
    const at = Date.parse(entry.timestamp);
    const label = manager.getLabel(entry.id);
    nodes.push({
      id: entry.id,
      parentId: parentId ?? null,
      ...shown,
      ...(Number.isFinite(at) ? { at } : {}),
      ...(label ? { label: label.slice(0, 200) } : {}),
    });
  }
  const leafId = manager.getLeafId();
  let leaf = (leafId === null ? undefined : nearest.get(leafId)) ?? null;
  if (nodes.length <= TREE_NODES_MAX) return { nodes, leaf };
  nodes = nodes.slice(-TREE_NODES_MAX);
  const kept = new Set(nodes.map((node) => node.id));
  for (const node of nodes)
    if (node.parentId !== null && !kept.has(node.parentId))
      node.parentId = null;
  if (leaf !== null && !kept.has(leaf)) leaf = null;
  return { nodes, leaf, truncated: true };
}

/** Entries a Collab room sends its guests whatever omp version runs. */
const CONVERSATION: Partial<Record<SessionEntry["type"], true>> = {
  message: true,
  custom_message: true,
  compaction: true,
  branch_summary: true,
};

/** Where the session's active branch ends, as `BranchLeafFrame` tells it. */
export function branchLeaf(
  manager: Pick<OmpSessions, "getEntries" | "getLeafId" | "getEntry">,
): Pick<BranchLeafFrame, "newest" | "leaf"> {
  const entries = manager.getEntries();
  const newest: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry) break;
    newest.push(entry.id);
    if (CONVERSATION[entry.type]) break;
  }
  const leaf: (string | null)[] = [];
  let at = manager.getLeafId();
  while (at !== null) {
    const entry = manager.getEntry(at);
    if (!entry || entry.type === "reset_boundary") break;
    leaf.push(at);
    if (CONVERSATION[entry.type]) return { newest, leaf };
    at = entry.parentId;
  }
  leaf.push(null);
  return { newest, leaf };
}

/** Why a move does not happen, in words for the phone. */
class Refusal extends Error {}

export interface RewindHost {
  /** {@link rewindSession}, asked for each command: it can change. */
  session: () => AgentSession | undefined;
  ctx: ExtensionContext;
  /** The transcript goes through a Collab room, whose user rows are keyed by
   *  their entry's id. */
  collab: boolean;
  rewound: (clientId: string | undefined, draft: string | undefined) => void;
  tree: (clientId: string | undefined, tree: SessionTree) => void;
  refuse: (
    action: "rewindTo" | "treeFetch",
    message: string,
    clientId: string | undefined,
  ) => void;
  /** The session's work was stopped, and omp dropped the messages queued. */
  stopped: () => void;
  /** An omp call failed. */
  failed: () => void;
}

/** The phone's `rewindTo`, `rewindCancel` and `treeFetch`, run on omp's own
 *  session as the desk's `/rewind` and `/tree` run. Its methods never throw. */
export class RewindControl {
  readonly #host: RewindHost;
  /** The phone's move in progress. */
  #move: { summarize: boolean; cancelled: boolean } | undefined;

  constructor(host: RewindHost) {
    this.#host = host;
  }

  /** A phone's move runs: a prompt sent now would run on the branch the
   *  session is about to leave. */
  get moving(): boolean {
    return this.#move !== undefined;
  }

  tree({ clientId }: TreeFetchFrame): void {
    try {
      this.#host.tree(clientId, sessionTree(this.#host.ctx.sessionManager));
    } catch {
      this.#host.failed();
      this.#host.refuse(
        "treeFetch",
        "omp could not read the session's tree.",
        clientId,
      );
    }
  }

  async to(frame: RewindToFrame): Promise<void> {
    const { clientId } = frame;
    if (this.#move) {
      this.#host.refuse(
        "rewindTo",
        "The session is already moving to another point.",
        clientId,
      );
      return;
    }
    const move = { summarize: frame.summarize === true, cancelled: false };
    this.#move = move;
    let done: { draft: string | undefined } | { refused: string };
    try {
      done = { draft: await this.#run(frame, move) };
    } catch (error) {
      if (!(error instanceof Refusal)) this.#host.failed();
      done = {
        refused:
          error instanceof Refusal
            ? error.message
            : move.summarize
              ? "omp could not summarize the branch, so the session stayed where it is."
              : "omp could not rewind the session.",
      };
    }
    this.#move = undefined;
    if ("refused" in done)
      this.#host.refuse("rewindTo", done.refused, clientId);
    else this.#host.rewound(clientId, done.draft);
  }

  /** Give up the running move if it summarizes: any other is over at once. */
  cancel(): void {
    if (!this.#move?.summarize) return;
    this.#move.cancelled = true;
    this.#host.session()?.abortBranchSummary();
  }

  /** omp is about to move, and can be aborted from here on: a cancel that
   *  came before is honoured now. */
  beforeTree(): SessionBeforeTreeResult | undefined {
    return this.#move?.cancelled ? { cancel: true } : undefined;
  }

  /** Make the move; resolves the text of a user message moved to. */
  async #run(
    frame: RewindToFrame,
    move: { summarize: boolean; cancelled: boolean },
  ): Promise<string | undefined> {
    const { ctx } = this.#host;
    const session = this.#host.session();
    const command = session?.extensionRunner?.createCommandContext();
    if (!session || !command)
      throw new Refusal("This session can't be rewound from the phone.");
    if (session.isSessionTransitioning)
      throw new Refusal("The session is changing right now. Try again.");
    if (ctx.getPendingPlanReview?.())
      throw new Refusal("A plan waits for your answer. Answer it first.");
    const entry = this.#target(frame.target);
    const looping = () => ctx.sessionModes?.getState().loop.status === "active";
    const working =
      session.isBusyForSnapshot || ctx.hasPendingMessages() || looping();
    if (working && frame.stop !== true)
      throw new Refusal(
        "The session is working now, so it did not move. Try again to stop it first.",
      );
    if (frame.stop === true) {
      await session.abortForRewind();
      this.#host.stopped();
      // The loop would send its prompt again on the new branch. omp takes the
      // switch only once the session is idle.
      if (looping()) {
        const exit = await ctx.sessionModes?.set({
          mode: "loop",
          action: "exit",
        });
        if (exit?.ok === false)
          throw new Refusal(
            `The session's work stopped, but its loop did not, so it did not move: ${exit.message}`,
          );
      }
      if (session.isBusyForSnapshot)
        throw new Refusal(
          "The session started working again, so it did not move. Try again.",
        );
    }
    const cancelled = "The rewind was cancelled. The session did not move.";
    if (move.cancelled) throw new Refusal(cancelled);
    const editorWasEmpty = ctx.ui.getEditorText().trim() === "";
    const { cancelled: stayed } = await command.navigateTree(entry.id, {
      summarize: move.summarize,
    });
    if (stayed)
      throw new Refusal(
        move.cancelled ? cancelled : "omp did not make that move.",
      );
    // A user message is rewound past: it left the branch.
    const draft = userText(entry);
    if (
      draft === undefined ||
      ctx.sessionManager.getBranch().some(({ id }) => id === entry.id)
    )
      return undefined;
    // omp put it into the desk's empty editor too. The phone has it now, and
    // left there it would be sent twice, or stay through the next rewind.
    if (editorWasEmpty) ctx.ui.setEditorText("");
    return draft;
  }

  #target(target: RewindToFrame["target"]): SessionEntry {
    const manager = this.#host.ctx.sessionManager;
    let entry: SessionEntry | undefined;
    if ("entry" in target) entry = manager.getEntry(target.entry);
    else if (this.#host.collab)
      entry = manager.getBranch().find(({ id }) => `m:${id}` === target.row);
    else entry = userRowEntry(manager.getBranch(), target.row);
    if (!entry || clearedAway(entry, lastClearAt(manager.getEntries())))
      throw new Refusal("That message is no longer part of this conversation.");
    return entry;
  }
}
