/**
 * Zod schemas for the inbound Collab `HostFrame` variants the guest adapter
 * consumes. The relay authenticates frames cryptographically (AES-256-GCM with
 * the room key), but the host is a foreign, fast-moving protocol (COLLAB_PROTO
 * churn), so every decrypted frame is parsed here at the trust boundary rather
 * than cast. Only consumed fields are modelled; objects `.passthrough()` extras,
 * and unknown `t` values fail the union and are left out by the caller — the
 * tolerant-skip pi-wire itself prescribes. A session entry in an unknown shape
 * costs only itself: it keeps its place in the session tree.
 */
import { z } from "zod";

const contentBlock = z
  .object({
    type: z.string(),
    text: z.string().optional(),
    // `thinking` blocks (in an assistant message) carry the reasoning text;
    // `redactedThinking` blocks carry none.
    thinking: z.string().optional(),
    // `toolCall` blocks (in an assistant message) carry the invocation.
    id: z.string().optional(),
    name: z.string().optional(),
    arguments: z.unknown().optional(),
    intent: z.string().optional(),
  })
  .passthrough();

const textOrBlocks = z.union([z.string(), z.array(contentBlock)]);

const wireMessage = z
  .object({
    role: z.string(),
    // Absent on what the user did at the desk: an `@file` (`fileMention`), a
    // `!` or `$` command (`bashExecution`, `pythonExecution`).
    content: textOrBlocks.default(""),
    // Present on a `toolResult` message: which call it answers and its outcome.
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    isError: z.boolean().optional(),
  })
  .passthrough();

const sessionEntry = z
  .object({
    type: z.string(),
    id: z.string().optional(),
    // The entry's place in the session tree, linked to entries guests
    // receive (omp's `linkToWireAncestors`): null at the root or past a
    // `/clear`. An entry appended off the active branch names the leaf it
    // left in place (`activeLeafId`).
    parentId: z.string().nullable().optional(),
    activeLeafId: z.string().nullable().optional(),
    message: wireMessage.optional(),
    customType: z.string().optional(),
    content: textOrBlocks.optional(),
    display: z.boolean().optional(),
  })
  .passthrough();
/** One line of an omp session file (JSONL): Collab replicates the same
 *  entries, so a subagent's transcript parses as a snapshot's entries do. */
export const CollabSessionEntrySchema = sessionEntry;

/** The first field of `error` and what was wrong with it: names only, never
 *  a value, which may be the user's text. */
export function shapeProblem(error: z.ZodError): string | undefined {
  const issue = error.issues[0];
  return issue && `${issue.path.join(".")} ${issue.code}`;
}

/** The `type` of an entry this agent cannot read. */
const UNREADABLE_ENTRY = "unreadable";
/** What is kept of one: its place in the session tree, so a rewind past it is
 *  still followed, and what to say of it in the log. */
const unreadableEntry = z
  .object({
    id: z.string().optional().catch(undefined),
    parentId: z.string().nullable().optional().catch(undefined),
    activeLeafId: z.string().nullable().optional().catch(undefined),
    type: z.string().optional().catch(undefined),
  })
  .catch({});

/** One entry of a room, read on its own: one in an unknown shape does not
 *  take the rest of its frame with it. */
const roomEntry = z.unknown().transform((raw): z.infer<typeof sessionEntry> => {
  const entry = sessionEntry.safeParse(raw);
  if (entry.success) return entry.data;
  const { type: was, ...link } = unreadableEntry.parse(raw);
  return {
    ...link,
    type: UNREADABLE_ENTRY,
    was,
    problem: shapeProblem(entry.error),
  };
});

/** What an entry this agent could not read was; undefined for any other. */
export function unreadable(
  entry: CollabSessionEntry,
): { type?: string; problem?: string } | undefined {
  if (entry.type !== UNREADABLE_ENTRY) return undefined;
  const { was, problem } = entry;
  return {
    ...(typeof was === "string" ? { type: was } : {}),
    ...(typeof problem === "string" ? { problem } : {}),
  };
}

const agentEvent = z
  .object({
    type: z.string(),
    message: z.union([wireMessage, z.string()]).optional(),
    toolCallId: z.string().optional(),
    toolName: z.string().optional(),
    args: z.unknown().optional(),
    result: z.unknown().optional(),
    partialResult: z.unknown().optional(),
    isError: z.boolean().optional(),
    intent: z.string().optional(),
    // On `agent_end`: false while the run goes on after this loop (a retry, a
    // reminder, a background job that resumes it).
    isTerminal: z.boolean().optional(),
    // On an `agent_end` that is not terminal: only outside work (a background
    // job) resumes the run.
    awaitingAsyncWork: z.boolean().optional(),
    // On `auto_retry_start`: how long omp waits before it sends the request
    // again, and what that failed on (`errorMessage`).
    delayMs: z.number().optional(),
    // On `auto_retry_end`: false when omp gave the retry up, and why.
    success: z.boolean().optional(),
    finalError: z.string().optional(),
    // On `auto_retry_start`; on an `auto_compaction_end` that failed, which
    // may also say it was stopped (`aborted`) or had nothing to do (`skipped`).
    errorMessage: z.string().optional(),
    aborted: z.boolean().optional(),
    skipped: z.boolean().optional(),
    // On a `notice` (its text is `message`): omp's own word to the user.
    level: z.string().optional(),
    source: z.string().optional(),
    // On `message_update`: the stream event behind it (`thinking_end`, ...).
    assistantMessageEvent: z
      .object({ type: z.string() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const sessionState = z
  .object({
    isStreaming: z.boolean(),
    // omp 19.4.10+; a fresh `state` follows each start and end.
    isCompacting: z.boolean().optional(),
    isRetrying: z.boolean().optional(),
    sessionName: z.string().optional(),
    cwd: z.string().optional(),
    model: z
      .object({ id: z.string(), name: z.string(), provider: z.string() })
      .partial()
      .passthrough()
      .optional(),
    contextUsage: z
      .object({
        percent: z.number().nullable(),
        tokens: z.number().nullable().optional(),
        contextWindow: z.number().nullable().optional(),
      })
      .passthrough()
      .optional(),
    thinkingLevel: z.string().optional(),
  })
  .passthrough();

const sessionHeader = z
  .object({
    title: z.string().optional(),
    cwd: z.string().optional(),
    id: z.string().optional(),
  })
  .passthrough();

const uiRequest = z
  .object({
    reqId: z.number(),
    kind: z.enum(["select", "editor"]),
    title: z.string(),
    options: z
      .array(
        z.union([
          z.string(),
          z
            .object({ label: z.string(), description: z.string().optional() })
            .passthrough(),
        ]),
      )
      .optional(),
    initialIndex: z.number().optional(),
    selectionMarker: z.enum(["radio", "checkbox"]).optional(),
    /** omp 18.16+: the options of a checkbox select already picked; a toggle
     *  flips one of them. */
    checkedIndices: z.array(z.number().int()).optional(),
    helpText: z.string().optional(),
    prefill: z.string().optional(),
    /** omp 18.18.9+: the select asks for a permission (a tool approval, a
     *  settings change, a consent), not an answer. */
    approval: z.boolean().optional(),
  })
  .passthrough();

/** One agent of the host's registry (pi-wire `AgentSnapshot`). `kind` and
 *  `status` stay open strings: a kind the phone cannot show is dropped by the
 *  translator, never the whole list. */
const agentSnapshot = z
  .object({
    id: z.string(),
    displayName: z.string(),
    kind: z.string(),
    parentId: z.string().nullish(),
    status: z.string(),
    hasSessionFile: z.boolean(),
    createdAt: z.number(),
    lastActivity: z.number(),
  })
  .passthrough();

/** The fields of a `task:subagent:progress` bus payload (pi-wire
 *  `SubagentProgressPayload.progress`, an `AgentProgress`) the agent list
 *  shows; `id` is the subagent's registry id, `agent` its agent type. */
export const CollabSubagentProgressSchema = z
  .object({
    progress: z
      .object({
        id: z.string(),
        agent: z.string().optional(),
        status: z.string().optional(),
        tokens: z.number().optional(),
        lastIntent: z.string().optional(),
        currentTool: z.string().optional(),
        currentToolArgs: z.string().optional(),
        currentToolIntent: z.string().optional(),
        // Set while its failed model request is to be sent again, from
        // `startedAtMs` on for `delayMs` and until that request succeeds.
        retryState: z
          .object({
            errorMessage: z.string(),
            startedAtMs: z.number(),
            delayMs: z.number(),
          })
          .optional()
          .catch(undefined),
      })
      .passthrough(),
  })
  .passthrough();

/** A `task:subagent:lifecycle` bus payload (pi-wire
 *  `SubagentLifecyclePayload`): `status` is `started`, or how the run ended
 *  (`completed`, `failed`, `aborted`). */
export const CollabSubagentLifecycleSchema = z.object({
  id: z.string(),
  status: z.string(),
});

/** A call's `details.async`: the background job (or jobs, `jobIds`, of a
 *  batched `task`) that outlives it. */
export const CollabAsyncDetailsSchema = z.object({
  async: z.object({
    state: z.string(),
    jobId: z.string().optional(),
    jobIds: z.array(z.string()).optional(),
  }),
});

const jobEnd = z.object({
  id: z.string().optional(),
  jobId: z.string().optional(),
  status: z.string().optional(),
});
const jobEnds = z.array(jobEnd).optional().catch(undefined);
/** Where omp stores how background jobs ended: in the `details` of an
 *  `async-result` message (`jobs`, by `jobId`), and in those of a call that
 *  waited for, cancelled or read jobs (`jobs`, `cancelled`, `proc`, by `id`),
 *  after which omp sends no `async-result` for them. */
export const CollabJobEndsSchema = z.object({
  jobs: jobEnds,
  cancelled: jobEnds,
  proc: z
    .object({ job: jobEnd.optional().catch(undefined), jobs: jobEnds })
    .optional()
    .catch(undefined),
});

/** The `details` of omp's `todo` tool result: the whole list after `op`
 *  (`view` reads it and changes nothing; absent on legacy entries). */
export const CollabTodoDetailsSchema = z
  .object({
    op: z.string().optional(),
    phases: z.array(
      z
        .object({
          name: z.string(),
          tasks: z.array(
            z.object({ content: z.string(), status: z.string() }).passthrough(),
          ),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/** The `details` of the `skill-prompt` custom message a skill run (omp's
 *  `/skill:<name>`) leaves: `prompt` is what the user typed. */
export const CollabSkillPromptDetailsSchema = z
  .object({ prompt: z.string() })
  .passthrough();

export const CollabHostFrameSchema = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("welcome"),
    proto: z.number(),
    header: sessionHeader,
    state: sessionState,
    agents: z.array(agentSnapshot).optional(),
    entryCount: z.number(),
    readOnly: z.boolean().optional(),
  }),
  z.object({
    t: z.literal("snapshot-chunk"),
    entries: z.array(roomEntry),
    final: z.boolean(),
  }),
  z.object({ t: z.literal("entry"), entry: roomEntry }),
  z.object({ t: z.literal("event"), event: agentEvent }),
  z.object({ t: z.literal("state"), state: sessionState }),
  z.object({ t: z.literal("agents"), agents: z.array(agentSnapshot) }),
  // Mirrored EventBus traffic; `data` is parsed per channel by its consumer.
  z.object({ t: z.literal("bus"), channel: z.string(), data: z.unknown() }),
  z.object({ t: z.literal("ui-request"), request: uiRequest }),
  z.object({ t: z.literal("ui-request-end"), reqId: z.number() }),
  // The answer to one `fetch-transcript`: the agent's session file (JSONL)
  // from the asked byte, `newSize` the next offset. `file` (omp 19.4.8+):
  // the identity of the file read, absent on an error or a start-over.
  z.object({
    t: z.literal("transcript"),
    reqId: z.number(),
    text: z.string(),
    newSize: z.number(),
    error: z.string().optional(),
    file: z
      .object({
        dev: z.string().optional(),
        ino: z.string().optional(),
        birthtimeNs: z.string().optional(),
      })
      .optional(),
  }),
  z.object({ t: z.literal("bye"), reason: z.string() }),
  // `resync` (omp 18.18.7+): the host shed this guest, which fell behind,
  // and drops what it sends until it says `hello` again.
  z.object({
    t: z.literal("error"),
    message: z.string(),
    resync: z.literal(true).optional(),
  }),
]);

export type CollabHostFrame = z.infer<typeof CollabHostFrameSchema>;
export type CollabUiRequest = z.infer<typeof uiRequest>;
export type CollabSessionState = z.infer<typeof sessionState>;
export type CollabSessionEntry = z.infer<typeof sessionEntry>;
export type CollabAgentEvent = z.infer<typeof agentEvent>;
export type CollabWireMessage = z.infer<typeof wireMessage>;
export type CollabAgentSnapshot = z.infer<typeof agentSnapshot>;
export type CollabSubagentProgress = z.infer<
  typeof CollabSubagentProgressSchema
>["progress"];
