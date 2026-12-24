/**
 * What a phone tool card shows, derived alike by every host emitter (the
 * bridge's IPC feed and its restart backfill, the Collab translator), so a
 * card reads the same live, after a reconnect and in either mode.
 *
 * Its `title` is one line naming the call: the model's stated intent, else
 * the call's key argument. Its `preview`, the body the card opens to, holds
 * that argument whole and, once the call has output, the head of it. Both are
 * bounded: the host-agent keeps each card's last frame and sends it again in
 * every phone's replay.
 *
 * A reply (omp 18.14 to 19.5: Markdown the agent wrote to `out://` mid-task)
 * is no card: a stored transcript's replies show as assistant prose, as omp's
 * transcript drew them ({@link replyWriteText}, {@link toolReplies},
 * {@link replyRowId}). omp 19.6.1 removed the channel, so only the backfill
 * and Collab snapshots of sessions recorded before it hold replies.
 */
import type { ToolDiffFile, ToolDiffLine } from "./frames";
import { parseXdevWrite } from "./xdev";

/** Longest card title, in characters. */
export const TOOL_TITLE_MAX = 200;
/** The status of a call that never ended of its own: its run or process
 *  ended first (an interrupt, a crash, a session that went away). */
export const TOOL_INTERRUPTED = "interrupted";
/** The key argument's share of a card body. */
const ARGUMENT_CHARS = 500;
const ARGUMENT_LINES = 12;
/** The output's share of a card body. */
const OUTPUT_CHARS = 1500;
const OUTPUT_LINES = 30;
/** Longest card body, in characters: the argument, a blank line, the output. */
export const TOOL_PREVIEW_MAX = ARGUMENT_CHARS + 2 + OUTPUT_CHARS;

/** Argument keys that name what a call acts on, most telling first. */
const KEY_ARGUMENTS = [
  "command",
  "cmd",
  "script",
  "code",
  "pattern",
  "query",
  "url",
  "path",
  "file",
  "filePath",
  "file_path",
  "input",
  "prompt",
  "task",
  "text",
  "name",
];

/** A tool call as its card names and describes it, from what its start
 *  carries; the end of a call carries no arguments to derive it again. */
export interface ToolCard {
  /** The card's label: the tool, or the device an `xd://` write runs. */
  name: string;
  /** One line naming the call: its intent, else its key argument. */
  title: string;
  /** The key argument whole, within bounds: the body until output comes. */
  argument: string;
  /** The file the call names (its `path` or `file`), as given; "" when none. */
  file: string;
}

/** Cut `text` to `length` characters without splitting a surrogate pair. */
function cutAt(text: string, length: number): string {
  const code = text.charCodeAt(length - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
}

/** Terminal escape sequences: OSC (to BEL or ST; an unterminated one runs to
 *  the end), CSI (7-bit and the C1 byte), then the other ESC sequences
 *  (charset picks, keypad modes, cursor saves). */
const ANSI = new RegExp(
  [
    "(?:\\u001b\\]|\\u009d)[^\\u0007\\u001b\\u009c]*(?:\\u0007|\\u001b\\\\|\\u009c|$)",
    "(?:\\u001b\\[|\\u009b)[0-?]*[ -/]*[@-~]",
    "\\u001b[ -/]*[0-~]",
  ].join("|"),
  "g",
);

/** `text` without terminal escape sequences: a phone shows no colors, and
 *  the codes would show as text. */
export function stripAnsi(text: string): string {
  return text.includes("\u001b") ||
    text.includes("\u009b") ||
    text.includes("\u009d")
    ? text.replace(ANSI, "")
    : text;
}

/** Whitespace collapsed to single spaces, cut to a title's length. */
function oneLine(text: string): string {
  const flat = stripAnsi(text).replace(/\s+/g, " ").trim();
  return flat.length > TOOL_TITLE_MAX
    ? `${cutAt(flat, TOOL_TITLE_MAX - 1)}\u2026`
    : flat;
}

/** `text` as a card shows it: escape codes gone, line endings unified,
 *  trailing blank space dropped. */
function cardText(text: string): string {
  return stripAnsi(text).replace(/\r\n?/g, "\n").trimEnd();
}

/**
 * `text` in at most `maxChars` characters and `maxLines` lines: line endings
 * unified, trailing blank space dropped, and "…" where it was cut (on a line
 * of its own when whole lines were left out).
 */
function clip(text: string, maxChars: number, maxLines: number): string {
  const all = cardText(text);
  let end = all.length;
  let at = -1;
  for (let line = 1; line <= maxLines; line++) {
    at = all.indexOf("\n", at + 1);
    if (at === -1) break;
    if (line === maxLines) end = at;
  }
  const limit = maxChars - 2;
  const midLine = end > limit;
  if (midLine) end = limit;
  if (end === all.length) return all;
  const head = cutAt(all, end).trimEnd();
  return midLine ? `${head}\u2026` : `${head}\n\u2026`;
}

/** A call's arguments by name; undefined unless they are a JSON object.
 *  Tool arguments are arbitrary per-tool JSON: every read checks its type. */
function argumentMap(args: unknown): Map<string, unknown> | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return undefined;
  return new Map<string, unknown>(Object.entries(args));
}

/** The argument that says most about a call, whole: the first key argument
 *  set, else the arguments as compact JSON (long strings cut); "" for none. */
function keyArgument(args: unknown): string {
  if (typeof args === "string") return args;
  const values = argumentMap(args);
  if (values === undefined || values.size === 0) return "";
  for (const key of KEY_ARGUMENTS) {
    const value = values.get(key);
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return JSON.stringify(args, (_key: string, value: unknown) =>
    typeof value === "string" && value.length > 120
      ? `${value.slice(0, 120)}\u2026`
      : value,
  );
}

/** The text of a tool's output: a string, a content array (a stored result
 *  message's), or a result's `content`; images and other blocks add none. */
function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  const content =
    typeof output === "object" && output !== null && "content" in output
      ? output.content
      : output;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content)
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
    )
      texts.push(block.text);
  return texts.join("\n");
}

/**
 * Name and describe a call from its start: the tool (for an `xd://` write,
 * the device, summarized by its own decoded arguments), its intent, its
 * arguments.
 */
export function describeToolCall(
  toolName: string,
  args: unknown,
  intent?: string,
): ToolCard {
  const xdev = parseXdevWrite(toolName, args);
  const key = keyArgument(xdev ? xdev.content : args);
  // An `xd://` write's `path` names the device, never a file.
  const values = xdev ? undefined : argumentMap(args);
  let file = "";
  for (const name of ["path", "file"]) {
    const value = values?.get(name);
    if (typeof value !== "string" || value.trim() === "") continue;
    file = value.trim();
    break;
  }
  return {
    name: xdev ? xdev.device : toolName,
    title: oneLine(intent ?? "") || oneLine(key),
    argument: clip(key, ARGUMENT_CHARS, ARGUMENT_LINES),
    file,
  };
}

/** omp's former reply URL scheme (`out://`, a `reply`-scoped write in omp
 *  before 19.6.1). */
const REPLY_URL = /^out:\/\//i;

/**
 * The reply a call sends when it is a `write` to omp's reply URL (`out://`):
 * its `content`, the agent's mid-task message to the user, which omp draws as
 * assistant prose rather than a card ("" when it carries none). Undefined for
 * any other call. omp's own check (pi-tui `isReplyWrite`) reads `path`, else
 * `file_path`.
 */
export function replyWriteText(
  toolName: string,
  args: unknown,
): string | undefined {
  if (toolName !== "write") return undefined;
  const values = argumentMap(args);
  const path = values?.get("path");
  const target = typeof path === "string" ? path : values?.get("file_path");
  if (typeof target !== "string" || !REPLY_URL.test(target)) return undefined;
  const content = values?.get("content");
  return typeof content === "string" ? content : "";
}

/**
 * The replies a tool result carries, oldest first: what its commands wrote
 * to `out://` (`cmd > out://` in bash, a bridged call in eval) before omp
 * 19.6.1, which omp kept in `details.replies` and drew as assistant prose
 * after the call. `result` is a stored result message.
 */
export function toolReplies(result: unknown): string[] {
  if (typeof result !== "object" || result === null || !("details" in result))
    return [];
  const details = result.details;
  if (typeof details !== "object" || details === null) return [];
  if (!("replies" in details) || !Array.isArray(details.replies)) return [];
  return details.replies.filter(
    (reply): reply is string => typeof reply === "string",
  );
}

/** The row of call `callId`'s `index`-th reply (a reply write's is 0), the
 *  same from every emitter so a phone updates it in place. */
export function replyRowId(callId: string, index = 0): string {
  return `${callId}:reply:${index}`;
}

/**
 * A card's body once the call has output (streamed so far, or its result):
 * the call's argument, a blank line, then the head of the output text. With
 * no text out yet the body stays the argument; a call whose start was not
 * seen shows its output alone.
 */
export function toolPreview(
  call: ToolCard | undefined,
  output: unknown,
): string {
  const text = clip(outputText(output), OUTPUT_CHARS, OUTPUT_LINES);
  const argument = call?.argument ?? "";
  if (text === "") return argument;
  return argument === "" ? text : `${argument}\n\n${text}`;
}

/** The card status a background job's settled state (omp's
 *  `details.async.state`) shows. */
export const JOB_STATUS: Record<string, string> = {
  completed: "done",
  failed: "error",
  cancelled: "cancelled",
};

/** A tool result's background-job state (`details.async.state`): `running`
 *  while a call's job outlives it, then the state it settled in. Since omp
 *  19.4.9 only a bash call still running after its foreground window, eval,
 *  and a `task` that does not wait for its agents report one. A shell job a
 *  call starts with `cmd &` (and a subagent's jobs handed to its parent)
 *  leaves the call's result without it: the card ends with the call, and the
 *  job shows in the session's job strip, which the bridge fills from omp's
 *  job snapshot in both modes. */
export function jobState(result: unknown): string | undefined {
  const job = argumentMap(
    argumentMap(argumentMap(result)?.get("details"))?.get("async"),
  );
  const state = job?.get("state");
  return typeof state === "string" ? state : undefined;
}

/** The card status of a call that returned `result`. omp marks no error on
 *  one whose background job failed or still runs; its job state tells. */
export function toolEndStatus(result: unknown, isError: boolean): string {
  if (isError) return "error";
  const state = jobState(result);
  if (state === undefined) return "done";
  return state === "running" ? "running" : (JOB_STATUS[state] ?? "done");
}

/** The answer an `ask` result records for one question: omp 19's form
 *  answer text, else the options chosen, then the custom text typed,
 *  comma-separated; "" for none. */
function askAnswer(result: Map<string, unknown>): string {
  const answer = result.get("answer");
  if (typeof answer === "string") return answer;
  const chosen = result.get("selectedOptions");
  const picks = Array.isArray(chosen)
    ? chosen.filter((pick): pick is string => typeof pick === "string")
    : [];
  const custom = result.get("customInput");
  if (typeof custom === "string" && custom.trim() !== "") picks.push(custom);
  return picks.join(", ");
}

/** The questions an `ask` call's arguments hold, in order. */
function askQuestions(args: unknown): string[] {
  const questions = argumentMap(args)?.get("questions");
  if (!Array.isArray(questions)) return [];
  const texts: string[] = [];
  for (const question of questions) {
    const text = argumentMap(question)?.get("question");
    if (typeof text === "string" && text.trim() !== "") texts.push(text);
  }
  return texts;
}

/**
 * The card a finished `ask` call leaves in the transcript: each question and
 * the answer it got, from the result's `details` (omp's own: `answers[]` for
 * an omp 19 form, `results[]` for several questions, else the one question's
 * fields). A result with no such details (an answer sent from the phone
 * through the bridge carries only text, a cancelled ask only its error) shows
 * the questions from the call's `args` and the output text under them. The
 * title is the question, or the count.
 */
export function askResultCard(
  args: unknown,
  result: unknown,
): { title: string; preview: string } {
  const details = argumentMap(argumentMap(result)?.get("details"));
  const several = details?.get("answers") ?? details?.get("results");
  const records =
    details === undefined
      ? []
      : Array.isArray(several)
        ? several.map(argumentMap)
        : [details];
  const rows: { question: string; answer: string }[] = [];
  for (const record of records) {
    const question = record?.get("question");
    if (record === undefined || typeof question !== "string") continue;
    rows.push({ question, answer: askAnswer(record) });
  }
  const answered = rows.some((row) => row.answer !== "");
  let body: string;
  let questions: string[];
  if (answered) {
    questions = rows.map((row) => row.question);
    body = rows
      .map((row) => `${row.question}\n\u2192 ${row.answer || "no answer"}`)
      .join("\n\n");
  } else {
    questions =
      rows.length > 0 ? rows.map((r) => r.question) : askQuestions(args);
    const lines = cardText(outputText(result)).split("\n");
    // One output line per question reads as that question's answer.
    body =
      questions.length > 1 && lines.length === questions.length
        ? questions.map((q, i) => `${q}\n\u2192 ${lines[i]}`).join("\n\n")
        : [questions.join("\n"), lines.join("\n")]
            .filter((part) => part.trim() !== "")
            .join("\n\n");
  }
  return {
    title:
      questions.length === 0
        ? "Question"
        : questions.length === 1
          ? oneLine(questions[0] ?? "")
          : `${questions.length} questions`,
    preview: clip(body, TOOL_PREVIEW_MAX, OUTPUT_LINES + ARGUMENT_LINES),
  };
}

/**
 * A call's whole output text, cleaned as its card shows it, when the card's
 * preview cannot hold all of it; undefined when the preview shows it whole.
 * The host-agent keeps this text for a phone that asks (`toolOutputFetch`).
 */
export function clippedToolOutput(output: unknown): string | undefined {
  const all = cardText(outputText(output));
  return clip(all, OUTPUT_CHARS, OUTPUT_LINES) === all ? undefined : all;
}

/** Most diff lines a card carries, over all the files of one edit. Twice a
 *  preview's output lines: the host-agent keeps every card's last frame and
 *  sends it again in each phone's replay, so a diff stays near its size. */
export const TOOL_DIFF_MAX_LINES = 60;
/** Most characters of diff text a card carries, over all its lines. */
const DIFF_CHARS = 4000;
/** Longest diff line kept, in characters; a longer one ends in "…". */
const DIFF_LINE_CHARS = 400;
/** One line of omp's edit diff: its sign (`+`, `-`, or a space for context),
 *  its line number (padded with spaces), `|`, then the line's text (which
 *  may hold any character, U+2028 included). A blank line stands for the
 *  unchanged lines between two changes. */
const DIFF_LINE = /^([+\- ]) *(\d+)\|(.*)$/s;

/** One line of omp's diff as a card carries it; undefined for a line in no
 *  known shape. */
function diffLine(raw: string): ToolDiffLine | undefined {
  if (raw === "") return { kind: "gap", text: "" };
  const match = DIFF_LINE.exec(raw);
  if (!match) return undefined;
  const [, sign, number, body = ""] = match;
  const text = stripAnsi(body).trimEnd();
  return {
    kind: sign === "+" ? "add" : sign === "-" ? "del" : "ctx",
    line: Number(number),
    text:
      text.length > DIFF_LINE_CHARS
        ? `${cutAt(text, DIFF_LINE_CHARS - 1)}\u2026`
        : text,
  };
}

/** Longest reason a file of a partly applied edit carries, in characters. */
const DIFF_FAILED_CHARS = 300;

/** Why an edit left one of its files as it was, from that file's result. */
function editFailure(entry: Map<string, unknown>): string {
  for (const key of ["displayErrorText", "errorText"]) {
    const text = entry.get(key);
    if (typeof text === "string" && text.trim() !== "")
      return clip(text, DIFF_FAILED_CHARS, OUTPUT_LINES);
  }
  return "The edit was not applied.";
}

/** What an edit's result `details` says of each file: its diff, or why it was
 *  not applied (`failed`). From each file's own result (`perFileResults`, a
 *  multi-file edit), else the one file's. A file whose path is not given gets
 *  "". An edit that applied to no file has none: its card is an error, whose
 *  text says why. */
function diffSources(
  details: Map<string, unknown>,
): { path: string; diff: string; failed?: string }[] {
  const perFile = details.get("perFileResults");
  const entries = Array.isArray(perFile) ? perFile.map(argumentMap) : [details];
  const sources: { path: string; diff: string; failed?: string }[] = [];
  let applied = false;
  for (const entry of entries) {
    if (entry === undefined) continue;
    const named = entry.get("path");
    const path = typeof named === "string" ? named : "";
    if (entry.get("isError") === true) {
      sources.push({ path, diff: "", failed: editFailure(entry) });
      continue;
    }
    applied = true;
    const diff = entry.get("diff");
    if (typeof diff === "string" && diff !== "") sources.push({ path, diff });
  }
  return applied ? sources : [];
}

/**
 * The files an edit changed and their diffs, from its result (`details.diff`
 * and `details.perFileResults` of omp's `edit` tool), bounded by
 * `TOOL_DIFF_MAX_LINES` and a character budget: a file cut short is
 * `clipped`, and every later file keeps its name with no lines. A file the
 * edit was not applied to is listed with why (`failed`): omp calls an edit
 * done when any of its files changed. `file` names the file when the result
 * does not (the call's own `path`). Undefined when the result holds no diff.
 */
export function toolDiff(
  result: unknown,
  file = "",
): ToolDiffFile[] | undefined {
  const details = argumentMap(argumentMap(result)?.get("details"));
  if (details === undefined) return undefined;
  let lines = TOOL_DIFF_MAX_LINES;
  let chars = DIFF_CHARS;
  const files: ToolDiffFile[] = [];
  for (const source of diffSources(details)) {
    if (source.failed !== undefined) {
      files.push({
        path: source.path || file,
        lines: [],
        failed: source.failed,
      });
      continue;
    }
    const out: ToolDiffLine[] = [];
    let gap = false;
    let clipped = false;
    for (const raw of source.diff.replace(/\r\n?/g, "\n").split("\n")) {
      const line = diffLine(raw);
      if (line === undefined) continue;
      // A gap shows only between two lines it separates.
      if (line.kind === "gap") {
        gap = out.length > 0;
        continue;
      }
      const take = gap ? [{ kind: "gap" as const, text: "" }, line] : [line];
      if (lines < take.length || chars < line.text.length) {
        clipped = true;
        lines = 0;
        break;
      }
      lines -= take.length;
      chars -= line.text.length;
      out.push(...take);
      gap = false;
    }
    if (out.length === 0 && !clipped) continue;
    const path = source.path || file;
    files.push(
      clipped ? { path, lines: out, clipped: true } : { path, lines: out },
    );
  }
  return files.length > 0 ? files : undefined;
}

/** Longest `toolOutput` chunk, in UTF-16 code units. */
export const TOOL_OUTPUT_CHUNK_CHARS = 64 * 1024;

/** `text` cut into the ordered pieces `toolOutput` frames carry, each at most
 *  `size` code units (a lone surrogate pair one over, when `size` is 1), never
 *  splitting a surrogate pair; one piece at least. */
export function chunkToolOutput(
  text: string,
  size: number = TOOL_OUTPUT_CHUNK_CHARS,
): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > size) {
    const head = cutAt(rest, size) || rest.slice(0, 2);
    chunks.push(head);
    rest = rest.slice(head.length);
  }
  chunks.push(rest);
  return chunks;
}
