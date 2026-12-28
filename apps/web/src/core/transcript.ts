import type {
  AgentRow,
  ControlFrame,
  JobRow,
  JobsFrame,
  MediaChunkFrame,
  MediaErrorFrame,
  MediaInitFrame,
  ModesFrame,
  MsgFrame,
  PromptCache,
  SessionBusy,
  SessionCommand,
  SetModeFrame,
  TodosFrame,
  ToolDiffFile,
  ToolFrame,
  ToolOutputErrorFrame,
  ToolOutputFrame,
  TranscriptPageFrame,
  TranscriptTrimmedFrame,
  TranscriptWindowFrame,
  UplinkFrame,
} from "@omp-remote/protocol";
import {
  MAX_RESOURCE_BYTES,
  TOOL_INTERRUPTED,
  displayTitle,
  normalizePromptText,
  transcriptRowKey,
} from "@omp-remote/protocol";
import type { AgentTranscriptView } from "./agent-transcripts";
import { fromBase64, toBase64 } from "./base64";
import type { Rewind, Rewound, TreeFetch } from "./rewind";
import type { UnsentPrompt } from "./unsent-prompts";

/**
 * A live session transcript, reduced from the ordered bridge event feed
 * (`@omp-remote/protocol` `UplinkFrame`s relayed over the sealed channel). The
 * reducer is the deterministic, testable heart of the session view:
 * the DOM render is a thin projection of `TranscriptState`.
 *
 * Contract (no bridge capture dictates these yet — decided here):
 * - `msg.text` is a FULL SNAPSHOT of the block at that phase, so `update`/`end`
 *   REPLACE the accumulated text (never concatenate); robust under drop-oldest.
 * - `msg.role` carries assistant / thinking / user; the render keys a class off it.
 * - entries (message blocks + tool cards) keep FIRST-SEEN order, keyed by
 *   `msgId` / `callId`; later frames for a known key mutate in place. Local
 *   echoes of sent prompts wait last, in send order, until the host's user
 *   message confirms one: it then moves to where the host has it, after all
 *   that is confirmed, where a replay puts it too. A reply that streams new
 *   text after a later confirmed user message moves below that message: omp
 *   took the message in first, so the text arriving now answers it (the
 *   host-agent reorders its retained frames the same way for a replay).
 * - the rows of a `transcriptWindow` wait for its end, and then are the
 *   session's newest rows, in the host's order (`applyWindow`).
 * - omp's `/clear` (`transcriptCleared`) drops every host row from then or
 *   before; what only this phone holds stays.
 * - A move of omp's active branch in place (`transcriptRewound`: a desk
 *   rewind, `/tree`) drops the host rows it names; a row sent again later
 *   comes back, last.
 */

export interface MessageEntry {
  kind: "message";
  msgId: string;
  role: string;
  text: string;
  /** True while the block is still streaming; false once its `end` phase lands. */
  streaming: boolean;
  /** Set while this is a local, unconfirmed echo of a just-sent prompt — the send
   *  mode — awaiting the host's user message to confirm it: a `steer` is not
   *  yet steered in, a `followUp` not yet started. */
  pending?: "steer" | "followUp";
  /** A local echo's `PromptFrame.clientId`, which the host names on the user
   *  message it becomes. */
  clientId?: string;
  /** A local echo's send mode as the prompt carried it (`aside` waits as a
   *  `followUp`), so a resend sends it the same way. */
  promptMode?: "steer" | "followUp" | "aside";
  /** A local echo's session command (`PromptFrame.command`), so a resend
   *  runs it again rather than sending its text. */
  promptCommand?: PromptCommand;
  /** A local echo sent with photos or files: `here` in the page that sent it,
   *  `gone` in a later one, which has no copy to send again. Kept once omp
   *  took it in, for a resend after its turn failed. */
  attached?: "here" | "gone";
  /** A local echo sent from this page with files its bubble does not show:
   *  this phone keeps no copy of those. Kept as `attached` is. */
  files?: true;
  /** A failed echo put back from this device (`restoreLocalEcho`), or moved
   *  to its session's new id: it waits last, as a waiting one does, while the
   *  session's history comes in, which may hold it. */
  restored?: true;
  /** True once a local echo is known not to have reached omp: the host refused
   *  it, the session ended first, or a resync showed the host never got it.
   *  The host's user message still confirms it if one comes after all. */
  failed?: boolean;
  /** Media embedded in this message (downlink images, assembled from media frames). */
  media?: MediaEntry[];
  /** Host epoch ms the message was written, or first seen by the host; taken
   *  from the first frame that carries it and kept. Absent from older hosts
   *  and from local echoes until the host's frame adopts them. */
  at?: number;
  /** The msg frame's `kind`: what produced a `system` message (e.g.
   *  `async-result`), for labelling its notice card, or on a user message
   *  `btw-inject` (`BTW_INJECT_KIND`), a request a `/btw` side answer passed
   *  to the session. Named apart from the entry discriminator `kind`. */
  msgKind?: string;
  /** On an `async-result` notice: its jobs did not all complete
   *  (`MsgFrame.outcome`). */
  outcome?: MsgFrame["outcome"];
}

export interface MediaEntry {
  mediaId: string;
  /** Source filename, if the host knew it (for the download name). */
  name?: string;
  /** The reference in the message's text it stands for (`MediaInitFrame`):
   *  the message draws it there. */
  src?: string;
  mimeType: string;
  size: number;
  totalChunks: number;
  chunks: (Uint8Array | undefined)[];
  received: number;
  /**
   * `deferred`: a backfill only announced it; its bytes stay on the host until
   * this phone asks for them (`mediaFetch`). `expired`: the host no longer
   * holds it.
   */
  status: "deferred" | "loading" | "ready" | "error" | "expired";
  /** The image's bytes as a self-contained URL: a `data:` URL assembled from
   *  its chunks, or an object URL of this phone's own copy of a photo it
   *  sent. */
  dataUrl?: string;
  /** The bytes behind that object URL, for a resend. */
  file?: Blob;
  /** Set once this phone asked the host for a deferred image's bytes; see
   *  {@link claimMediaFetch}. */
  requested?: boolean;
  /** A photo this phone sent, shown from its own copy since the send. The
   *  host's announcement of that image takes this entry over (its id, never
   *  a second copy to load); see {@link reduceTranscript}. */
  local?: true;
}

/** A photo or video this phone sent with a prompt, as the prompt's echo shows
 *  it; `mimeType` tells which (a video plays in the bubble). */
export interface SentImage {
  /** An object URL of the phone's own copy, the file it uploaded; a `data:`
   *  URL for a resend of the host's copy. */
  url: string;
  /** The bytes behind the object URL, for a resend: it can't be fetched. */
  file?: Blob;
  name: string;
  mimeType: string;
  size: number;
}

export interface ToolEntry {
  kind: "tool";
  callId: string;
  name: string;
  status: string;
  preview: string;
  /** Stable one-line summary of the call (command/path/intent). */
  title: string;
  /** True once the tool call's `end` phase lands. */
  done: boolean;
  /** Images embedded in this tool's result (downlink media, assembled from frames). */
  media?: MediaEntry[];
  /** On an ended edit: the files it changed and their diffs. */
  diff?: ToolDiffFile[];
  /** True when the host's `end` frame said the preview cuts the output and
   *  the host keeps the whole of it (`toolOutputFetch` can get it). */
  truncated?: boolean;
  /** The whole output, once the reader asked for it; see {@link ToolOutput}. */
  output?: ToolOutput;
  /** Host epoch ms of the call, taken from the first frame that carries it
   *  and kept; a `transcriptCleared` drops the cards from before it. Absent
   *  from older hosts. */
  at?: number;
}

/**
 * The whole output of a call, fetched on the reader's request.
 * `wanted`: to be asked for (the next draw sends the fetch; see
 * {@link claimToolOutputFetch}). `asked`: the fetch went out, nothing came
 * back yet. `loading`: chunks are arriving. `ready`: `text` holds it all.
 * `expired`: the host no longer keeps it.
 */
export interface ToolOutput {
  status: "wanted" | "asked" | "loading" | "ready" | "expired";
  /** The chunks received so far, in order (while `loading`). */
  chunks: string[];
  /** How many chunks the answer has (while `loading`). */
  count: number;
  /** The whole text, once `ready`. */
  text?: string;
  /** The answer being taken in lost a chunk: the rest of it is ignored. */
  broken?: boolean;
}

export type TranscriptEntry = MessageEntry | ToolEntry;

/** A session command a prompt runs (`PromptFrame.command`). */
export type PromptCommand = NonNullable<
  Extract<ControlFrame, { t: "prompt" }>["command"]
>;

/** A built-in omp mode switch the phone asked for (`SetModeFrame.request`). */
export type ModeRequest = SetModeFrame["request"];

/** The session's built-in omp modes, from its latest `modes` frame. */
export type SessionModes = Omit<ModesFrame, "t" | "sessionId">;

/** One phase of the session's todo list (`TodosFrame.phases`). */
export type TodoPhase = TodosFrame["phases"][number];

/**
 * A mode switch this phone sent that the session has not answered yet: the
 * next `modes` frame answers it, whatever it shows, and a `controlError` for
 * `setMode` refuses it. `at` is this phone's clock when it went out.
 */
export interface ModeChange {
  request: ModeRequest;
  at: number;
}

/**
 * A host rename (`renameSession`) this phone sent that the session has not
 * answered yet: a title other than `before` answers it, and a
 * `controlError` for `renameSession` refuses it.
 */
export interface PendingRename {
  name: string;
  /** The session's own title when the rename went out. */
  before: string;
  at: number;
}

export interface Footer {
  /** The model's id within its provider (IPC feed) or its name (Collab). */
  model: string;
  /** Its catalog id (`provider/id`) and display name, from a host that
   *  knows them. */
  modelId?: string;
  modelName?: string;
  thinkingLevel?: string;
  contextPct?: number;
  contextTokens?: number;
  contextWindow?: number;
  streaming: boolean;
  title: string;
  fastMode?: boolean;
  /** omp compacts the context, or waits to retry a failed request. */
  busy?: SessionBusy;
  /** While it waits to retry: what the request failed on, and host epoch ms
   *  when omp sends it again; see `StateFrame`. */
  busyReason?: string;
  busyUntil?: number;
  /** A dialog only the desk shows waits for the user; see `StateFrame`. */
  deskWait?: string;
  /** What the next message finds in the prompt cache; see `StateFrame`. */
  promptCache?: PromptCache;
}

export interface TranscriptState {
  /** Message blocks and tool cards, in first-seen order. */
  entries: TranscriptEntry[];
  /** Latest `state` footer, or undefined until the first `state` frame. */
  footer: Footer | undefined;
  /** The first non-empty session title observed, pinned so omp's later re-titles
   *  never change how the session is labelled. */
  title: string | undefined;
  /** Latest live async-job snapshot, or undefined until the first `jobs`
   *  frame; `ended` says how the last ones finished, newest last. */
  jobs:
    | { running: JobRow[]; recent: number; ended?: JobsFrame["ended"] }
    | undefined;
  /** True once the session emitted `bye`. */
  ended: boolean;
  /** It ended without a goodbye while its run was open (`ByeFrame`). */
  unexpected?: true;
  /** What came since a `transcriptWindow` started; its end applies it. */
  window?: WindowContent[];
  /** The host rows held when the link was last replaced, until a window comes:
   *  between them and those that came since, some may be missing. */
  joined?: ReadonlySet<string>;
  /** Rows the host keeps that its replay left out; see {@link OlderRows}. */
  older?: OlderRows;
  /** The calls branch moves took away, by row key: moved back to, one may come
   *  by its end alone. */
  movedOff?: Set<string>;
  /** When the session's last `/clear` that this phone took emptied it
   *  (`transcriptCleared`); a clear no newer than it changes nothing. */
  clearedAt?: number;
  /** The session's modes, once its bridge sent them (`modes`). */
  modes?: SessionModes;
  /** A mode switch waiting on the session; see {@link ModeChange}. */
  modeChange?: ModeChange;
  /** The commands a prompt may run (`commands`), once the bridge sent them. */
  commands?: SessionCommand[];
  /** The session's agents (`agents`), once its host sent them. */
  agents?: AgentRow[];
  /** The session's todo list (`todos`); empty once cleared. */
  todos?: TodoPhase[];
  /** A host rename waiting on the session; see {@link PendingRename}. */
  rename?: PendingRename;
  /** Subagent transcripts this phone fetched, by agent id; a new map on
   *  every change (see `AppStore.claimAgentTranscriptFetch`). */
  agentTranscripts?: ReadonlyMap<string, AgentTranscriptView>;
  /** What this phone sent each subagent, by agent id; a new map, chat and
   *  changed echo on every change (see `AppStore.addAgentChat`). */
  agentChats?: Map<string, AgentChat>;
  /** This phone's last move of the session to another point of its tree,
   *  until the session made it (see `AppStore.beginRewind`). */
  rewind?: Rewind;
  /** A move of this phone the session made, for the open view to take in
   *  once (see `AppStore.takeRewound`). */
  rewound?: Rewound;
  /** The session's tree as this phone fetched it (`treeFetch`); gone once
   *  the session moved. */
  tree?: TreeFetch;
}

/** What {@link reduceTranscript} folds in. */
type TranscriptFrame =
  | UplinkFrame
  | ToolOutputFrame
  | ToolOutputErrorFrame
  | TranscriptTrimmedFrame
  | TranscriptPageFrame
  | TranscriptWindowFrame;

/** The frames a `transcriptWindow` brackets: rows, their images, and whether
 *  the host keeps older ones. */
type WindowContent =
  | MsgFrame
  | ToolFrame
  | TranscriptTrimmedFrame
  | MediaInitFrame
  | MediaChunkFrame
  | MediaErrorFrame;

/** What this phone sent one subagent of the session. */
export interface AgentChat {
  /** Local echoes of the messages sent, oldest first, until the subagent's
   *  fetched rows show them: role "user", `clientId` set, `pending: "steer"`
   *  while waiting, `failed: true` (pending unset) once known not delivered. */
  echoes: MessageEntry[];
  /** Why the last message did not reach the subagent; cleared by the next
   *  send to it. */
  error?: string;
}

/**
 * Rows older than the replay sent, still kept on the host
 * (`transcriptTrimmed`); a `transcriptFetch` gets them a batch at a time.
 */
export interface OlderRows {
  /** The oldest kept row's key (`transcriptRowKey`): holding it, this phone
   *  has everything the host keeps. */
  oldest: string;
  /** The `before` of this phone's fetch still waiting on its page. */
  asked?: string;
  /** A window said so: every row held is from after those, none missing. */
  windowed?: true;
}

export function emptyTranscript(): TranscriptState {
  return {
    entries: [],
    footer: undefined,
    jobs: undefined,
    ended: false,
    title: undefined,
  };
}

/** Where a new host entry goes: after all that is confirmed, before the local
 *  echoes still waiting to be taken in and those put back (they stay last, in
 *  send order). */
function hostIndex(state: TranscriptState): number {
  let at = state.entries.length;
  while (at > 0) {
    const e = state.entries[at - 1];
    if (e?.kind !== "message" || (e.pending === undefined && !e.restored))
      break;
    at--;
  }
  return at;
}

/** Move `entry` to where a new host entry goes. */
function moveToHost(state: TranscriptState, entry: TranscriptEntry): void {
  state.entries.splice(state.entries.indexOf(entry), 1);
  state.entries.splice(hostIndex(state), 0, entry);
}

function messageFor(
  state: TranscriptState,
  msgId: string,
  role: string,
): MessageEntry {
  for (const e of state.entries)
    if (e.kind === "message" && e.msgId === msgId) return e;
  const entry: MessageEntry = {
    kind: "message",
    msgId,
    role,
    text: "",
    streaming: true,
  };
  state.entries.splice(hostIndex(state), 0, entry);
  return entry;
}

/**
 * The local echo a host user message confirms: the one its `clientId` names,
 * else (a host that names none, or lost track of the prompt) the oldest
 * waiting one whose text matches. A refused prompt is not adopted by text: a
 * later desk message with the same words is its own row, and the bubble keeps
 * its Resend. A late echo with the `clientId` still confirms a failed one. A
 * named prompt this phone does not hold waiting is another device's, or
 * confirmed already, and confirms nothing here.
 */
function localEcho(
  state: TranscriptState,
  frame: MsgFrame,
): MessageEntry | undefined {
  const text =
    frame.clientId === undefined ? normalizePromptText(frame.text) : undefined;
  for (const e of state.entries) {
    if (e.kind !== "message" || e.role !== "user") continue;
    if (e.pending === undefined && e.failed !== true) continue;
    if (
      frame.clientId === undefined
        ? e.pending !== undefined && normalizePromptText(e.text) === text
        : e.clientId === frame.clientId
    )
      return e;
  }
  return undefined;
}

/**
 * The entry a msg frame updates: the one with its id; else, for a user
 * message, the local echo it confirms, moved to where the host has it; else a
 * new entry. A known reply that streams new text after a later confirmed user
 * message moves below it; a re-sent frame (same text) or its `end` leaves it.
 */
function msgEntry(state: TranscriptState, frame: MsgFrame): MessageEntry {
  const at = state.entries.findIndex(
    (e) => e.kind === "message" && e.msgId === frame.msgId,
  );
  const known = state.entries[at];
  if (known?.kind === "message") {
    // Its host learned only now whose prompt it is: the copy that waited for
    // it, or was given up on, goes.
    const { clientId } = frame;
    if (clientId !== undefined) {
      const copy = localEcho(state, frame);
      if (copy) state.entries.splice(state.entries.indexOf(copy), 1);
    }
    if (
      frame.phase !== "end" &&
      frame.role !== "user" &&
      frame.text !== known.text
    )
      for (let i = at + 1; i < state.entries.length; i++) {
        const e = state.entries[i];
        if (
          e?.kind === "message" &&
          e.role === "user" &&
          e.pending === undefined &&
          e.failed !== true
        ) {
          moveToHost(state, known);
          break;
        }
      }
    return known;
  }
  // A labelled user message (a `/btw` request) is no phone prompt.
  const echo =
    frame.role === "user" && frame.kind === undefined
      ? localEcho(state, frame)
      : undefined;
  if (echo === undefined) return messageFor(state, frame.msgId, frame.role);
  echo.msgId = frame.msgId;
  echo.pending = undefined;
  echo.failed = undefined;
  echo.restored = undefined;
  moveToHost(state, echo);
  return echo;
}

/** A local echo that will not be taken in: it stops waiting, and stays where
 *  the host's entries have reached. */
function failEcho(state: TranscriptState, entry: MessageEntry): void {
  entry.pending = undefined;
  entry.failed = true;
  moveToHost(state, entry);
}

/**
 * Mark the local echo of prompt `clientId` as not delivered; false when no
 * echo with that id still waits (it was confirmed, or failed already).
 */
export function failLocalEcho(
  state: TranscriptState,
  clientId: string,
): boolean {
  for (const e of state.entries)
    if (
      e.kind === "message" &&
      e.pending !== undefined &&
      e.clientId === clientId
    ) {
      failEcho(state, e);
      return true;
    }
  return false;
}

/**
 * Mark the subagent echoes `fail` picks as not delivered: each such echo,
 * its chat and the chats map are new objects, so a view sees the change.
 * With `error`, the chat of each agent with one says it as why. False when
 * `fail` picks none.
 */
export function failAgentEchoes(
  state: TranscriptState,
  fail: (echo: MessageEntry) => boolean,
  error?: string,
): boolean {
  const chats = state.agentChats;
  if (chats === undefined) return false;
  let next: Map<string, AgentChat> | undefined;
  for (const [agentId, chat] of chats) {
    if (!chat.echoes.some(fail)) continue;
    next ??= new Map(chats);
    next.set(agentId, {
      ...chat,
      echoes: chat.echoes.map((echo) =>
        fail(echo) ? { ...echo, pending: undefined, failed: true } : echo,
      ),
      ...(error === undefined ? {} : { error }),
    });
  }
  if (next === undefined) return false;
  state.agentChats = next;
  return true;
}

/**
 * Make the not-delivered echo of prompt `clientId` wait again, for a resend
 * under the same id or because its host still holds it after all: it goes
 * last, where waiting echoes stay, with no second bubble. `withoutPhotos`
 * drops its photos (their copies are gone, so the resend carries the text
 * only). False when no failed echo has that id.
 */
export function retryLocalEcho(
  state: TranscriptState,
  clientId: string,
  withoutPhotos = false,
): boolean {
  for (const e of state.entries) {
    if (e.kind !== "message" || e.failed !== true || e.clientId !== clientId)
      continue;
    e.failed = undefined;
    e.restored = undefined;
    e.pending = e.promptMode === "steer" ? "steer" : "followUp";
    if (withoutPhotos) {
      e.media = undefined;
      e.attached = undefined;
      e.files = undefined;
    }
    state.entries.splice(state.entries.indexOf(e), 1);
    state.entries.push(e);
    return true;
  }
  return false;
}

/**
 * Put back the echo of a prompt an earlier page load sent and never saw taken
 * in: not delivered as far as this phone knows, and last until the session's
 * history is in (`landRestored`). The history may still confirm it by its
 * `clientId`, as it does any failed one. False when an entry already has
 * that id.
 */
export function restoreLocalEcho(
  state: TranscriptState,
  msgId: string,
  prompt: UnsentPrompt,
): boolean {
  const { clientId, text, mode, command, attachments } = prompt;
  if (
    state.entries.some((e) => e.kind === "message" && e.clientId === clientId)
  )
    return false;
  state.entries.push({
    kind: "message",
    msgId,
    role: "user",
    text,
    streaming: false,
    failed: true,
    restored: true,
    clientId,
    promptMode: mode,
    ...(command === undefined ? {} : { promptCommand: command }),
    ...(attachments ? { attached: "gone" as const } : {}),
  });
  return true;
}

/** Take the not-delivered echo of prompt `clientId` away, as the user asked;
 *  false when none with that id failed (it waits, or omp has it). The host's
 *  row for it, should one come after all, is then a row like any other. */
export function dropLocalEcho(
  state: TranscriptState,
  clientId: string,
): boolean {
  const at = state.entries.findIndex(
    (e) => e.kind === "message" && e.failed === true && e.clientId === clientId,
  );
  if (at < 0) return false;
  state.entries.splice(at, 1);
  return true;
}

/** The session's history is in, or the reader went on: what was put back
 *  stays where it is now, and what comes next goes below it. */
export function landRestored(state: TranscriptState): void {
  for (const e of state.entries)
    if (e.kind === "message" && e.restored) e.restored = undefined;
}

/**
 * omp moved the session of `from` to a new id, `to`'s: the prompts it has not
 * taken in go with it, last. Returns their ids.
 */
export function moveLocalEchoes(
  from: TranscriptState,
  to: TranscriptState,
): string[] {
  const moved: string[] = [];
  from.entries = from.entries.filter((e) => {
    if (e.kind !== "message" || e.clientId === undefined) return true;
    if (e.pending === undefined && e.failed !== true) return true;
    if (e.failed) e.restored = true;
    to.entries.push(e);
    moved.push(e.clientId);
    return false;
  });
  return moved;
}

function mediaEntryFor(
  state: TranscriptState,
  mediaId: string,
): MediaEntry | undefined {
  for (const e of state.entries)
    if (e.media) for (const m of e.media) if (m.mediaId === mediaId) return m;
  return undefined;
}

/** An image as its announcement starts it: a deferred one holds no chunk slots
 *  (its chunks are not coming), a live one a slot per announced chunk. */
function mediaFrom(frame: MediaInitFrame): MediaEntry {
  const bad = frame.size > MAX_RESOURCE_BYTES;
  const deferred = frame.deferred === true;
  return {
    mediaId: frame.mediaId,
    name: frame.name,
    src: frame.src,
    mimeType: frame.mimeType,
    size: frame.size,
    totalChunks: frame.totalChunks,
    chunks:
      bad || deferred
        ? []
        : new Array<Uint8Array | undefined>(frame.totalChunks).fill(undefined),
    received: 0,
    status: bad ? "error" : deferred ? "deferred" : "loading",
  };
}

/**
 * Claim a fetch for a deferred image: true, marking it asked for, when
 * `mediaId` is deferred, not yet asked for, and no other image in this
 * session is on its way (asked for, or loading). One transfer at a time keeps
 * a fetch burst from overrunning the relay's per-phone buffer, which would
 * close the socket (1013) and restart every cut image. A redraw after the
 * current image lands asks for the next one. A fetch lost with its socket is
 * asked again after the next open (see `restartMediaTransfers`).
 */
export function claimMediaFetch(
  state: TranscriptState,
  mediaId: string,
): boolean {
  let target: MediaEntry | undefined;
  for (const e of state.entries)
    for (const m of e.media ?? []) {
      if (m.mediaId === mediaId) target = m;
      else if (
        m.status === "loading" ||
        (m.status === "deferred" && m.requested)
      )
        return false;
    }
  if (target?.status !== "deferred" || target.requested) return false;
  target.requested = true;
  return true;
}

/**
 * A fresh relay link lost whatever was in flight on the old one: every image
 * still loading, or asked for and unanswered, goes back to deferred and
 * un-asked. The resync's backfill re-announces the ones the host still holds;
 * the rest are fetched in turn and end `expired`, so no lost transfer holds the
 * one-at-a-time fetch gate shut.
 */
export function restartMediaTransfers(state: TranscriptState): void {
  for (const e of state.entries)
    for (const m of e.media ?? [])
      if (m.status === "loading" || m.status === "deferred") {
        m.status = "deferred";
        m.chunks = [];
        m.received = 0;
        m.requested = false;
      }
}

function toolEntry(
  state: TranscriptState,
  callId: string,
): ToolEntry | undefined {
  for (const e of state.entries)
    if (e.kind === "tool" && e.callId === callId) return e;
  return undefined;
}

/**
 * Claim a fetch of a call's whole output: true, marking it asked for, when
 * the call is ended, its host said `truncated`, and its output is not already
 * asked for, arriving, here, or expired. One fetch per card at a time. A fetch
 * cut by a lost chunk or a new socket goes back to `wanted` and is claimed
 * again on the next draw.
 */
export function claimToolOutputFetch(
  state: TranscriptState,
  callId: string,
): boolean {
  const entry = toolEntry(state, callId);
  if (!entry?.done || !entry.truncated) return false;
  if (entry.output && entry.output.status !== "wanted") return false;
  entry.output = { status: "asked", chunks: [], count: 0 };
  return true;
}

/** A fresh relay link lost any output answer in flight on the old one: each
 *  goes back to `wanted`, so the next draw asks for it again. */
export function restartToolOutputs(state: TranscriptState): void {
  for (const e of state.entries)
    if (
      e.kind === "tool" &&
      (e.output?.status === "asked" || e.output?.status === "loading")
    )
      e.output = { status: "wanted", chunks: [], count: 0 };
}

/**
 * omp's `/clear` emptied the session at `at`: every row the host sent from
 * then or before goes (one with no time too), and what only this phone
 * holds stays (prompts not taken in, control errors). The host keeps no
 * older rows either. A clear no newer than the last one taken is a re-send.
 */
function clearTranscript(state: TranscriptState, at: number): void {
  if (state.clearedAt !== undefined && at <= state.clearedAt) return;
  state.clearedAt = at;
  state.entries = state.entries.filter(
    (e) => hostRowKey(e) === undefined || (e.at !== undefined && e.at > at),
  );
  state.older = undefined;
}

/** Whether the last `/clear` emptied this row away: an agent that has not
 *  heard of the clear (it restarted, the session's bridge is not back) still
 *  sends the rows from before it. */
function clearedAway(state: TranscriptState, frame: { at?: number }): boolean {
  return (
    state.clearedAt !== undefined &&
    frame.at !== undefined &&
    frame.at <= state.clearedAt
  );
}

/** The key of the row an image belongs to. */
function anchorKey({ anchor }: MediaInitFrame): string {
  return transcriptRowKey(
    anchor.kind === "tool"
      ? { t: "tool", callId: anchor.callId }
      : { t: "msg", msgId: anchor.msgId },
  );
}

/** Keep `frame` for the end of the window it is in; false when it is in none
 *  or no part of one. */
export function takeIntoWindow(
  state: TranscriptState,
  frame: TranscriptFrame,
): boolean {
  if (state.window === undefined) return false;
  switch (frame.t) {
    case "msg":
    case "tool":
    case "transcriptTrimmed":
    case "mediaInit":
    case "mediaChunk":
    case "mediaError":
      state.window.push(frame);
      return true;
    default:
      return false;
  }
}

/**
 * Take in a whole window: the host's newest rows, in its order. Host rows
 * held from before the window's first row stay when that row is held, and was
 * already on the last link (`joined`); otherwise something may lie between, so
 * they go and paging brings all of it.
 * A row held from after it that the window does not have is gone from the
 * host. What only this phone holds stays below the row it was below, or last
 * when nothing came after it.
 */
function applyWindow(state: TranscriptState, frames: WindowContent[]): void {
  const rows = new Set<string>();
  let older = false;
  const content = frames.filter((f) => {
    if (f.t === "transcriptTrimmed") older = true;
    if (f.t !== "msg" && f.t !== "tool") return true;
    if (clearedAway(state, f)) return false;
    rows.add(transcriptRowKey(f));
    return true;
  });
  const [first] = rows;
  if (first === undefined) return;

  const held = [...state.entries];
  const keys = new Set(held.map(hostRowKey));
  // A reply still streaming when last seen may have moved down since, below
  // prompts omp took in (`msgEntry`): it says nothing of what is above it.
  const joint =
    state.joined?.has(first) === false
      ? -1
      : held.findIndex(
          (e) =>
            hostRowKey(e) === first && !(e.kind === "message" && e.streaming),
        );
  state.joined = undefined;
  let known = [...rows].findLastIndex((key) => keys.has(key));
  for (const f of content) {
    if (f.t === "mediaInit") {
      // An image of a row that is gone draws no empty message.
      const owner = anchorKey(f);
      if (!rows.has(owner) && !keys.has(owner)) continue;
    }
    // Above a row held before, a prompt with the words of one still waiting
    // is an older one: only its `clientId` could confirm it.
    if (f.t === "msg" && known > 0 && f.clientId === undefined)
      messageFor(state, f.msgId, f.role);
    if (f.t === "tool") toolFor(state, f.callId, f.name);
    if (f.t === "msg" || f.t === "tool") known -= 1;
    reduceTranscript(state, f);
  }

  const own = new Map<string | undefined, TranscriptEntry[]>();
  const waiting: TranscriptEntry[] = [];
  const left = new Set(state.entries);
  const before = held.slice(0, Math.max(joint, 0)).filter((e) => left.has(e));
  // One that still ran when it was last seen may have ended since, and only a
  // page says so: the rows held start below it.
  const open = older
    ? before.findLastIndex(
        (e) =>
          (e.kind === "tool" ? !e.done : e.streaming) &&
          !rows.has(hostRowKey(e) ?? ""),
      )
    : -1;
  const lastHost = held.findLastIndex((e) => hostRowKey(e) !== undefined);
  let above: string | undefined;
  for (const [i, e] of held.entries()) {
    if (i < joint || !left.has(e)) continue;
    const key = hostRowKey(e);
    if (key !== undefined) {
      if (rows.has(key)) above = key;
      continue;
    }
    if (
      (above === undefined && i > lastHost) ||
      (e.kind === "message" && (e.pending !== undefined || e.restored))
    )
      waiting.push(e);
    else own.set(above, [...(own.get(above) ?? []), e]);
  }
  const placed = new Map(state.entries.map((e) => [hostRowKey(e), e]));
  state.entries = [
    ...before.filter((e, i) => {
      const key = hostRowKey(e);
      return key === undefined || (i > open && !rows.has(key));
    }),
    ...(own.get(undefined) ?? []),
  ];
  for (const key of rows) {
    const entry = placed.get(key);
    if (entry) state.entries.push(entry, ...(own.get(key) ?? []));
  }
  state.entries.push(...waiting);

  // Before a row the last `/clear` emptied away there is nothing to load.
  if (!older || content.length < frames.length) state.older = undefined;
  else if (state.older) {
    state.older.windowed = true;
    // The page on its way goes above a row that may be gone.
    if (state.older.asked !== oldestHostRow(state))
      state.older.asked = undefined;
  }
}

/**
 * The row that already gives this reason for prompts lost just now: when omp
 * goes away, its host refuses every prompt it held one by one, and saying
 * why once is enough. Undefined once anything but prompts not taken in
 * followed it.
 */
function promptErrorRow(
  state: TranscriptState,
  message: string,
): MessageEntry | undefined {
  const last = state.entries.findLast(
    (e) =>
      e.kind !== "message" || (e.failed !== true && e.pending === undefined),
  );
  return last?.kind === "message" &&
    last.msgId.startsWith("control-error:prompt:") &&
    last.text === message
    ? last
    : undefined;
}

/** An entry's row key on the host (`transcriptRowKey`); undefined for what
 *  only this phone holds: an echo not taken in, a control error. */
export function hostRowKey(entry: TranscriptEntry): string | undefined {
  if (entry.kind === "tool")
    return transcriptRowKey({ t: "tool", callId: entry.callId });
  if (
    entry.pending !== undefined ||
    entry.failed === true ||
    entry.msgId.startsWith("control-error:")
  )
    return undefined;
  return transcriptRowKey({ t: "msg", msgId: entry.msgId });
}

/** The oldest row this phone holds that the host knows. */
function oldestHostRow(state: TranscriptState): string | undefined {
  for (const e of state.entries) {
    const key = hostRowKey(e);
    if (key !== undefined) return key;
  }
  return undefined;
}

/**
 * Whether the host keeps rows older than any this phone holds: `more` when
 * they can be asked for, `loading` while this phone's fetch is out, undefined
 * when the phone holds the oldest the host keeps.
 */
export function olderRows(
  state: TranscriptState,
): "more" | "loading" | undefined {
  const older = state.older;
  if (older === undefined || oldestHostRow(state) === undefined)
    return undefined;
  if (state.entries.some((e) => hostRowKey(e) === older.oldest))
    return undefined;
  return older.asked === undefined ? "more" : "loading";
}

/**
 * Claim a fetch of the rows before the oldest this phone holds: its key, to
 * send as `before`, marking it asked for; undefined when there is nothing to
 * ask for or a fetch is already out.
 */
export function claimTranscriptFetch(
  state: TranscriptState,
): string | undefined {
  if (olderRows(state) !== "more" || state.older === undefined) return;
  const before = oldestHostRow(state);
  state.older.asked = before;
  return before;
}

/** A fresh relay link lost a page in flight on the old one: it can be asked
 *  for again. */
export function restartTranscriptFetch(state: TranscriptState): void {
  if (state.older) state.older.asked = undefined;
}

/** A fresh relay link lost the answer to a tree fetch: the open tree asks
 *  again. False when none was out. */
export function restartTreeFetch(state: TranscriptState): boolean {
  if (state.tree?.state !== "pending" || state.tree.asked === undefined)
    return false;
  state.tree = { state: "pending", asked: undefined };
  return true;
}

/** Everything a relay link or a host-agent restart can cut: images, tool
 *  output answers and the older-rows page start over, and a window short of
 *  its end changes nothing. */
export function restartTranscriptTransfers(state: TranscriptState): void {
  state.window = undefined;
  state.joined ??= new Set(state.entries.flatMap((e) => hostRowKey(e) ?? []));
  restartMediaTransfers(state);
  restartToolOutputs(state);
  restartTranscriptFetch(state);
}

/**
 * Take in the page this phone asked for: its rows go above the row it was
 * asked before, in the host's order, but for those this phone holds already.
 * Pages go to every phone instance; one this phone did not ask for, or no
 * longer waits on, changes nothing.
 */
function takeOlderRows(
  state: TranscriptState,
  frame: TranscriptPageFrame,
): void {
  const older = state.older;
  if (older?.asked === undefined || older.asked !== frame.before) return;
  const page = emptyTranscript();
  // A row that names a prompt this phone shows as not delivered is that
  // prompt, taken in after all: the row stands for it, where omp has it.
  const named = new Set<string>();
  let { older: left } = frame;
  for (const f of frame.frames) {
    if (f.t === "mediaInit") {
      const owner = anchorKey(f);
      if (!page.entries.some((e) => hostRowKey(e) === owner)) continue;
    } else if (clearedAway(state, f)) {
      left = 0;
      continue;
    }
    reduceTranscript(page, f);
    if (f.t === "msg" && f.clientId !== undefined) named.add(f.clientId);
  }
  if (named.size > 0)
    state.entries = state.entries.filter(
      (e) =>
        e.kind !== "message" ||
        (e.pending === undefined && e.failed !== true) ||
        e.clientId === undefined ||
        !named.has(e.clientId),
    );
  const held = new Set<string>();
  for (const e of state.entries) {
    const key = hostRowKey(e);
    if (key !== undefined) held.add(key);
  }
  const rows = page.entries.filter((e) => {
    const key = hostRowKey(e);
    return key !== undefined && !held.has(key);
  });
  const at = state.entries.findIndex((e) => hostRowKey(e) === frame.before);
  state.entries.splice(Math.max(at, 0), 0, ...rows);
  state.older = left > 0 ? { ...older, asked: undefined } : undefined;
}

/**
 * Take in one chunk of a wanted output. Answers go to every phone instance,
 * so a card that did not ask ignores them. Any answer's chunk 0 (re)starts
 * the assembly: a second answer (another instance asked too) carries the same
 * text, and one starting while the card waits to ask again saves that fetch.
 * A repeated chunk is skipped. A chunk out of place (the host's held queue
 * lost one, or an answer this card joined midway) breaks the answer: its
 * remaining chunks are ignored, and its last one sends the card back to
 * `wanted`, so each broken answer costs one more fetch at most.
 */
function takeToolOutput(state: TranscriptState, frame: ToolOutputFrame): void {
  const output = toolEntry(state, frame.callId)?.output;
  if (!output) return;
  const { status } = output;
  if (frame.index === 0) {
    if (status !== "wanted" && status !== "asked" && status !== "loading")
      return;
    output.status = "loading";
    output.chunks = [frame.text];
    output.count = frame.count;
    output.broken = false;
  } else {
    if (status !== "asked" && status !== "loading") return;
    const inStep =
      status === "loading" && !output.broken && frame.count === output.count;
    if (inStep && frame.index < output.chunks.length) return;
    if (inStep && frame.index === output.chunks.length)
      output.chunks.push(frame.text);
    else {
      output.broken = true;
      output.chunks = [];
      if (frame.index === frame.count - 1) {
        output.status = "wanted";
        output.count = 0;
        output.broken = false;
      }
      return;
    }
  }
  if (output.chunks.length === output.count) {
    output.status = "ready";
    output.text = output.chunks.join("");
    output.chunks = [];
  }
}

/** The host no longer keeps an asked-for output. */
function expireToolOutput(
  state: TranscriptState,
  frame: ToolOutputErrorFrame,
): void {
  const output = toolEntry(state, frame.callId)?.output;
  if (output?.status !== "asked" && output?.status !== "loading") return;
  output.status = "expired";
  output.chunks = [];
}

function toolFor(
  state: TranscriptState,
  callId: string,
  name: string,
): ToolEntry {
  const found = toolEntry(state, callId);
  if (found) return found;
  const entry: ToolEntry = {
    kind: "tool",
    callId,
    name,
    status: "",
    preview: "",
    title: "",
    done: false,
  };
  state.entries.splice(hostIndex(state), 0, entry);
  return entry;
}

/** Whether call `callId`, of which a frame came that is no start, is one of
 *  the older rows the host keeps: its card comes with them, not at the end. */
function olderCall(state: TranscriptState, callId: string): boolean {
  return (
    state.older?.windowed === true &&
    olderRows(state) !== undefined &&
    toolEntry(state, callId) === undefined &&
    !state.movedOff?.has(transcriptRowKey({ t: "tool", callId }))
  );
}

/**
 * End everything still running in `state`: the process running it is gone
 * (the session said goodbye, left its machine's list, or came back in a new
 * process), so no end will ever come for it. A running call shows as
 * interrupted, and a message cut off mid-stream stays as far as it got. The
 * result takes that back, for a session that had only left the list; what
 * ended meanwhile stays ended.
 */
export function interruptProcess(state: TranscriptState): () => void {
  const cut: { entry: TranscriptEntry; status?: string }[] = [];
  for (const entry of state.entries)
    if (entry.kind === "message") {
      if (!entry.streaming) continue;
      entry.streaming = false;
      cut.push({ entry });
    } else if (!entry.done) {
      cut.push({ entry, status: entry.status });
      entry.done = true;
      entry.status = TOOL_INTERRUPTED;
    }
  return () => {
    for (const { entry, status } of cut)
      if (entry.kind === "message") entry.streaming = true;
      else if (entry.status === TOOL_INTERRUPTED) {
        entry.done = false;
        entry.status = status ?? "";
      }
  };
}

/**
 * The session is over as far as its machine says: it takes nothing more, so
 * what still waited on it (prompts, messages to its subagents, a mode switch,
 * a rename) never gets there. A late frame can still take an echo in (see
 * `localEcho`, and `AppStore.addAgentChat` for a subagent's).
 */
export function endTranscript(state: TranscriptState): void {
  state.ended = true;
  state.modeChange = undefined;
  state.rename = undefined;
  state.rewind = undefined;
  state.tree = undefined;
  for (const e of [...state.entries])
    if (e.kind === "message" && e.pending !== undefined) failEcho(state, e);
  failAgentEchoes(state, (echo) => echo.pending !== undefined);
}

/**
 * The session's own title is `title` now (its `state`, or its row in the
 * session list): a host rename waiting for a title other than the one it
 * started from is answered, and the session is labelled by its new name.
 * False when no rename waited or the title has not moved.
 */
export function settleRename(state: TranscriptState, title: string): boolean {
  const rename = state.rename;
  if (rename === undefined || title === rename.before) return false;
  state.rename = undefined;
  if (title.length > 0) state.title = title;
  return true;
}

/**
 * Fold one frame into `state`, mutating and returning it (O(1) for live use in
 * the store). Deterministic given frame order — `buildTranscript` is the pure
 * fold over a whole ordered list.
 */
export function reduceTranscript(
  state: TranscriptState,
  frame: TranscriptFrame,
): TranscriptState {
  if (takeIntoWindow(state, frame)) return state;
  switch (frame.t) {
    case "transcriptWindow": {
      const { window } = state;
      state.window = frame.phase === "start" ? [] : undefined;
      if (frame.phase === "end" && window) applyWindow(state, window);
      break;
    }
    case "msg": {
      const entry = msgEntry(state, frame);
      entry.text = frame.text;
      entry.role = frame.role;
      if (frame.kind !== undefined) entry.msgKind = frame.kind;
      if (frame.outcome !== undefined) entry.outcome = frame.outcome;
      entry.streaming = frame.phase !== "end";
      if (entry.at === undefined && frame.at !== undefined) entry.at = frame.at;
      break;
    }
    case "tool": {
      // An `ask` is a question while it is open: its card comes whole.
      if (
        frame.phase !== "start" &&
        frame.name !== "ask" &&
        olderCall(state, frame.callId)
      )
        break;
      const entry = toolFor(state, frame.callId, frame.name);
      if (entry.at === undefined && frame.at !== undefined) entry.at = frame.at;
      // Ending is final: a start or update after the end (a replayed or
      // reordered frame, an async task's late progress) never reopens it.
      if (entry.done && frame.phase !== "end") break;
      entry.name = frame.name;
      entry.status = frame.status;
      entry.preview = frame.preview;
      if (frame.title) entry.title = frame.title;
      if (frame.diff !== undefined) entry.diff = frame.diff;
      entry.done = frame.phase === "end";
      if (entry.done) entry.truncated = frame.truncated === true;
      break;
    }
    case "toolOutput": {
      takeToolOutput(state, frame);
      break;
    }
    case "toolOutputError": {
      expireToolOutput(state, frame);
      break;
    }
    case "transcriptTrimmed": {
      // A fetch still out stays out: its page answers the same rows.
      state.older = {
        oldest: frame.oldest,
        ...(state.older?.asked === undefined
          ? {}
          : { asked: state.older.asked }),
      };
      break;
    }
    case "transcriptPage": {
      takeOlderRows(state, frame);
      break;
    }
    case "transcriptCleared": {
      clearTranscript(state, frame.at);
      break;
    }
    case "transcriptRewound": {
      // omp moved the active branch in place: these rows are on no branch
      // it shows now. Dropping one this phone does not hold changes nothing.
      const dropped = new Set(frame.dropped);
      state.movedOff ??= new Set();
      for (const key of dropped)
        if (key.startsWith("t:")) state.movedOff.add(key);
      state.entries = state.entries.filter((e) => {
        const key = hostRowKey(e);
        return key === undefined || !dropped.has(key);
      });
      // The tree this phone holds still says where the session was.
      if (state.tree?.state === "ready") state.tree = undefined;
      break;
    }
    case "rewound": {
      // Every phone hears it; only the one that asked has a composer to
      // fill. An answer that comes after its time still counts.
      const { clientId } = frame;
      if (clientId === undefined || state.rewind?.clientId !== clientId) break;
      state.rewind = undefined;
      state.rewound = {
        clientId,
        ...(frame.draft === undefined ? {} : { draft: frame.draft }),
      };
      if (state.tree?.state === "ready") state.tree = undefined;
      break;
    }
    case "sessionTree": {
      // The answer to another phone's fetch, or to one given up on, is not
      // this phone's.
      if (
        state.tree?.state !== "pending" ||
        state.tree.asked === undefined ||
        state.tree.asked !== frame.clientId
      )
        break;
      state.tree = {
        state: "ready",
        nodes: frame.nodes,
        leaf: frame.leaf,
        truncated: frame.truncated === true,
      };
      break;
    }
    case "state": {
      const title = displayTitle(frame.title);
      state.footer = {
        model: frame.model,
        modelId: frame.modelId,
        modelName: frame.modelName,
        thinkingLevel: frame.thinkingLevel,
        contextPct: frame.contextPct,
        contextTokens: frame.contextTokens,
        contextWindow: frame.contextWindow,
        streaming: frame.streaming,
        title,
        fastMode: frame.fastMode,
        busy: frame.busy,
        busyReason: frame.busyReason,
        busyUntil: frame.busyUntil,
        deskWait: frame.deskWait,
        promptCache: frame.promptCache,
      };
      if (state.title === undefined && title.length > 0) state.title = title;
      settleRename(state, title);
      break;
    }
    case "jobs": {
      state.jobs = {
        running: frame.running,
        recent: frame.recent,
        ended: frame.ended,
      };
      break;
    }
    case "modes": {
      const { plan, precise, goal, controllable } = frame;
      state.modes = { plan, precise, goal, controllable };
      // Whatever it shows, the switch this phone asked for is answered: the
      // controls show the session's real state again.
      state.modeChange = undefined;
      break;
    }
    case "commands": {
      state.commands = frame.commands;
      break;
    }
    case "agents": {
      state.agents = frame.agents;
      break;
    }
    case "todos": {
      state.todos = frame.phases;
      break;
    }
    case "controlError": {
      // A refused prompt's echo first, then the notice explaining it.
      const { clientId } = frame;
      if (clientId !== undefined) failLocalEcho(state, clientId);
      // A message a subagent did not take: its chat says why too.
      if (frame.action === "agentChat" && clientId !== undefined)
        failAgentEchoes(
          state,
          (echo) => echo.clientId === clientId,
          frame.message,
        );
      // A refused switch or rename stops waiting: its control shows the
      // session's real state again, and the row below says why.
      if (frame.action === "setMode") state.modeChange = undefined;
      if (frame.action === "renameSession") state.rename = undefined;
      if (frame.action === "treeFetch") {
        // A read that failed: the open tree says why, no row does.
        if (
          clientId !== undefined &&
          state.tree?.state === "pending" &&
          state.tree.asked === clientId
        )
          state.tree = { state: "error", error: frame.message };
        break;
      }
      const { rewind } = state;
      if (
        frame.action === "rewindTo" &&
        clientId !== undefined &&
        rewind?.clientId === clientId
      ) {
        if (rewind.status === "cancelling") {
          // Asked for here, so no row says it as a failure.
          state.rewind = { ...rewind, status: "cancelled" };
          break;
        }
        state.rewind = { ...rewind, status: "failed", error: frame.message };
      }
      const said =
        frame.action === "prompt"
          ? promptErrorRow(state, frame.message)
          : undefined;
      if (said !== undefined) {
        moveToHost(state, said);
        break;
      }
      // Each failure is its own row, at the end where it happened: reusing
      // one row per action would rewrite an old one far up the transcript.
      // A clear drops host rows only, so the count is a fresh id.
      let seen = 0;
      for (const e of state.entries)
        if (e.kind === "message" && e.msgId.startsWith("control-error:"))
          seen++;
      const entry = messageFor(
        state,
        `control-error:${frame.action}:${seen}`,
        "system",
      );
      entry.text = frame.message;
      entry.streaming = false;
      break;
    }
    case "bye": {
      state.window = undefined;
      endTranscript(state);
      state.unexpected = frame.unexpected;
      if (state.footer)
        state.footer = {
          ...state.footer,
          streaming: false,
          busy: undefined,
          deskWait: undefined,
        };
      interruptProcess(state);
      break;
    }
    case "mediaInit": {
      if (frame.anchor.kind === "tool" && olderCall(state, frame.anchor.callId))
        break;
      const owner =
        frame.anchor.kind === "tool"
          ? toolFor(state, frame.anchor.callId, "")
          : messageFor(state, frame.anchor.msgId, "assistant");
      if (!owner.media) owner.media = [];
      const media = owner.media;
      const at = media.findIndex((m) => m.mediaId === frame.mediaId);
      const known = media[at];
      if (known === undefined) {
        // The host's copy of a photo this phone sent (its images come in the
        // order they were attached): the phone's own copy, shown since the
        // send, takes the host's id, so the bubble keeps one image and no
        // second copy is loaded. Its chunks, and an error, then find it ready.
        // A sent video is never model content, so the host never announces
        // one: it stays this phone's copy.
        const own = media.find(
          (m) => m.local && !m.mimeType.startsWith("video/"),
        );
        if (own === undefined) media.push(mediaFrom(frame));
        else {
          own.mediaId = frame.mediaId;
          own.local = undefined;
        }
        break;
      }
      // Announced again, an image starts over only when this phone lacks its
      // bytes. A deferred announcement comes with a backfill, after a resync
      // that may have cut a transfer short: it restarts an image still loading,
      // never a finished one, and leaves a deferred one as it is, so a fetch
      // sent just before the backfill landed is not asked twice (a lost fetch
      // is re-armed on the next socket open instead). A full one (a fetch
      // answer) starts an image deferred or expired here. Any other repeat
      // changes nothing.
      const restart = frame.deferred
        ? known.status === "loading"
        : known.status === "deferred" || known.status === "expired";
      if (restart) media[at] = mediaFrom(frame);
      break;
    }
    case "mediaChunk": {
      const m = mediaEntryFor(state, frame.mediaId);
      if (!m || m.status !== "loading") break;
      if (frame.index < 0 || frame.index >= m.chunks.length) {
        m.status = "error";
        break;
      }
      // Every phone hears every fetch answer, so a slot can arrive twice when
      // answers overlap a live transfer; the bytes are the same image's.
      if (m.chunks[frame.index] !== undefined) break;
      m.chunks[frame.index] = fromBase64(frame.data);
      m.received += 1;
      if (m.received !== m.totalChunks) break;
      let len = 0;
      const parts: Uint8Array[] = [];
      for (const c of m.chunks) {
        if (!c) {
          m.status = "error";
          break;
        }
        parts.push(c);
        len += c.length;
      }
      if (m.status === "error") break;
      if (len !== m.size) {
        m.status = "error";
        break;
      }
      const full = new Uint8Array(len);
      let off = 0;
      for (const c of parts) {
        full.set(c, off);
        off += c.length;
      }
      m.dataUrl = `data:${m.mimeType};base64,${toBase64(full)}`;
      m.chunks = [];
      m.status = "ready";
      break;
    }
    case "mediaError": {
      const m = mediaEntryFor(state, frame.mediaId);
      // A finished image stays whatever the host says later; `expired` answers
      // a fetch, so it concerns only an image still waiting on one.
      if (!m || m.status === "ready") break;
      if (frame.code !== "expired") m.status = "error";
      else if (m.status === "deferred") m.status = "expired";
      break;
    }
    // "hello" is session-meta/token bookkeeping — not part of the transcript.
  }
  return state;
}

/** Pure fold: build a transcript from an ordered frame list. */
export function buildTranscript(
  frames: readonly UplinkFrame[],
): TranscriptState {
  const state = emptyTranscript();
  for (const frame of frames) reduceTranscript(state, frame);
  return state;
}
