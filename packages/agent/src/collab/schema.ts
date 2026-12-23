/**
 * Zod schemas for the inbound Collab `HostFrame` variants the guest adapter
 * consumes. The relay authenticates frames cryptographically (AES-256-GCM with
 * the room key), but the host is a foreign, fast-moving protocol (COLLAB_PROTO
 * churn), so every decrypted frame is parsed here at the trust boundary rather
 * than cast. Only consumed fields are modelled; objects `.passthrough()` extras,
 * and unknown `t` values fail the union and are ignored by the caller — the
 * tolerant-skip pi-wire itself prescribes.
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
    content: textOrBlocks,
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
      })
      .passthrough(),
  })
  .passthrough();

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
    entries: z.array(sessionEntry),
    final: z.boolean(),
  }),
  z.object({ t: z.literal("entry"), entry: sessionEntry }),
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
