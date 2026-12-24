import { expect, test } from "bun:test";
import {
  type ControlFrame,
  type SessionMeta,
  TURN_ERROR_KIND,
  type UplinkFrame,
  turnErrorRowId,
} from "@omp-remote/protocol";
import type { DraftStorage } from "../src/core/composer-drafts";
import { resendFailedTurn } from "../src/core/resend";
import { sessionPulseFor } from "../src/core/session-activity";
import { AppStore } from "../src/core/store";
import {
  type MessageEntry,
  type SentImage,
  buildTranscript,
} from "../src/core/transcript";
import { failedTurnPrompts } from "../src/core/turn-errors";
import { UnsentPrompts } from "../src/core/unsent-prompts";

const LIMIT = "429 usage limit reached";

function msg(
  role: string,
  msgId: string,
  text: string,
  over: { kind?: string; clientId?: string } = {},
): UplinkFrame {
  return {
    t: "msg",
    sessionId: "s1",
    phase: "end",
    msgId,
    role,
    text,
    ...over,
  };
}
const user = (msgId: string, text: string, clientId?: string): UplinkFrame =>
  msg("user", msgId, text, clientId === undefined ? {} : { clientId });
const error = (of: string, text = LIMIT): UplinkFrame =>
  msg("system", turnErrorRowId(of), text, { kind: TURN_ERROR_KIND });
const tool = (callId: string): UplinkFrame => ({
  t: "tool",
  sessionId: "s1",
  phase: "end",
  callId,
  name: "bash",
  status: "done",
  preview: "",
  title: "ls",
});

/** An echo only this phone holds, last in the transcript. */
const echo = (
  text: string,
  over: Partial<MessageEntry> = {},
): MessageEntry => ({
  kind: "message",
  msgId: `pending-${text}`,
  role: "user",
  text,
  streaming: false,
  clientId: `c-${text}`,
  pending: "followUp",
  ...over,
});

/** The error rows with a Resend, as `<error's message>:<prompt's text>`. */
function offers(
  frames: readonly UplinkFrame[],
  echoes: readonly MessageEntry[] = [],
): string[] {
  const { entries } = buildTranscript(frames);
  return [...failedTurnPrompts([...entries, ...echoes])].map(
    ([id, prompt]) => `${id.replace(":error", "")}:${prompt.text}`,
  );
}

test("a turn that did nothing can be sent again: thinking, notices and an empty reply are not work", () => {
  expect(
    offers([
      user("u1", "go"),
      msg("thinking", "t1", "hm"),
      msg("assistant", "a0", " "),
      msg("system", "n1", "a job ended", { kind: "async-result" }),
      error("a1"),
    ]),
  ).toEqual(["a1:go"]);
});

test("a turn that wrote text or ran a tool offers no Resend, and neither does one no user message of this phone's started", () => {
  expect(
    offers([user("u1", "go"), msg("assistant", "a0", "On it."), error("a1")]),
  ).toEqual([]);
  expect(offers([user("u1", "go"), tool("c1"), error("a1")])).toEqual([]);
  expect(offers([error("a1")])).toEqual([]);
  // A `/btw` request is the nearest user message, and it is not sent again.
  expect(
    offers([
      user("u1", "go"),
      msg("user", "u2", "from the side", { kind: "btw-inject" }),
      error("a1"),
    ]),
  ).toEqual([]);
});

test("omp running the prompt again below its error row takes the Resend away; a later prompt's work does not", () => {
  const failed = [user("u1", "go"), error("a1")];
  expect(offers([...failed, msg("assistant", "a2", "Done.")])).toEqual([]);
  expect(
    offers([...failed, user("u2", "other"), msg("assistant", "a2", "Done.")]),
  ).toEqual(["a1:go"]);
  // Failed again: one button, on the newest row.
  expect(offers([...failed, error("a2")])).toEqual(["a2:go"]);
});

test("queued prompts that failed one after another each keep their own Resend until sent again", () => {
  const failed = [
    user("u1", "first"),
    error("a1"),
    user("u2", "second"),
    error("a2"),
  ];
  expect(offers(failed)).toEqual(["a1:first", "a2:second"]);
  // Waiting, or not delivered (its own bubble resends it), or taken in.
  expect(offers(failed, [echo(" first\n")])).toEqual(["a2:second"]);
  expect(
    offers(failed, [echo("first", { pending: undefined, failed: true })]),
  ).toEqual(["a2:second"]);
  expect(offers([...failed, user("u3", "second")])).toEqual(["a1:first"]);
  // The same words queued twice: the last failure has the button.
  expect(
    offers([user("u1", "go"), error("a1"), user("u2", "go"), error("a2")]),
  ).toEqual(["a2:go"]);
});

test("a message that never reached omp is not the prompt of the turn that failed below it", () => {
  const { entries } = buildTranscript([user("u1", "go"), error("a1")]);
  const [prompt, row] = entries;
  if (prompt === undefined || row === undefined) throw new Error("no rows");
  const lost = (text: string) =>
    echo(text, { pending: undefined, failed: true });
  const texts = (list: Parameters<typeof failedTurnPrompts>[0]) =>
    [...failedTurnPrompts(list).values()].map((e) => e.text);
  expect(texts([prompt, lost("lost"), row])).toEqual(["go"]);
  // The same words, not delivered: that bubble has the Resend.
  expect(texts([prompt, lost("go"), row])).toEqual([]);
});

test("two photo-only prompts are told apart by their photos", () => {
  const photo = (size: number): Partial<MessageEntry> => ({
    pending: undefined,
    media: [
      {
        mediaId: `m${size}`,
        mimeType: "image/png",
        size,
        totalChunks: 0,
        chunks: [],
        received: 0,
        status: "ready",
      },
    ],
  });
  const row = buildTranscript([error("a1"), error("a2")]).entries;
  const [first, second] = row;
  if (first === undefined || second === undefined) throw new Error("no rows");
  const one = echo("", { msgId: "u1", ...photo(1) });
  const two = echo("", { msgId: "u2", ...photo(2) });
  const again = echo("", { msgId: "u3", ...photo(1) });
  expect([...failedTurnPrompts([one, first, two, second]).keys()]).toEqual([
    "a1:error",
    "a2:error",
  ]);
  expect([
    ...failedTurnPrompts([one, first, two, second, again]).keys(),
  ]).toEqual(["a2:error"]);
});

// ---- Sending it again --------------------------------------------------------

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/a",
  project: "a",
  model: "m",
  title: "s1",
  pid: 1,
  startedAt: 1,
  controls: ["commands"],
};

function memoryStorage(): DraftStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
}

function setup(session: SessionMeta = META, storage = memoryStorage()) {
  const store = new AppStore();
  store.setUnsentPrompts(new UnsentPrompts(storage));
  store.setMachineList(["m1"]);
  store.applyFrame("m1", { t: "sessions", sessions: [session] });
  const sent: Extract<ControlFrame, { t: "prompt" }>[] = [];
  const uploaded: string[] = [];
  const answers = { confirm: false, asked: 0, taken: true };
  const deps = {
    store,
    upload: async (_sessionId: string, file: File) => {
      uploaded.push(`${file.name}:${file.type}:${await file.text()}`);
      return `res-${uploaded.length}`;
    },
    send: (frame: Extract<ControlFrame, { t: "prompt" }>) => {
      if (answers.taken) sent.push(frame);
      return answers.taken;
    },
    confirmWithoutPhotos: async () => {
      answers.asked += 1;
      return answers.confirm;
    },
  };
  return {
    storage,
    store,
    sent,
    uploaded,
    answers,
    kept: () => new UnsentPrompts(storage).list(),
    apply: (...frames: UplinkFrame[]) => {
      for (const frame of frames) store.applyFrame("m1", frame);
    },
    resend: (of: string) => resendFailedTurn(deps, "s1", turnErrorRowId(of)),
    last: () => {
      const entry = store.transcriptFor("s1")?.entries.at(-1);
      if (entry?.kind !== "message") throw new Error("no message");
      return entry;
    },
  };
}

test("the resend is a new prompt under a new clientId that waits and is kept as any sent one, and a second tap sends nothing", async () => {
  const h = setup();
  h.store.addPendingPrompt("s1", "run the tests", "steer", "c1");
  h.apply(user("u1", "run the tests", "c1"), error("a1"));
  expect(await Promise.all([h.resend("a1"), h.resend("a1")])).toEqual([
    "sent",
    "gone",
  ]);
  expect(h.sent).toHaveLength(1);
  const { clientId, ...frame } = h.sent[0] ?? {};
  expect(frame).toEqual({
    t: "prompt",
    sessionId: "s1",
    text: "run the tests",
    mode: "followUp",
  });
  expect(clientId).toBeString();
  expect(clientId).not.toBe("c1");
  expect(h.last()).toMatchObject({
    text: "run the tests",
    pending: "followUp",
    clientId,
  });
  expect(h.kept().map((prompt) => prompt.clientId)).toEqual([clientId ?? ""]);
  expect(await h.resend("a1")).toBe("gone");
});

test("a resend the link did not take leaves no echo, and can be tapped again", async () => {
  const h = setup();
  h.apply(user("u1", "go"), error("a1"));
  h.answers.taken = false;
  expect(await h.resend("a1")).toBe("not-taken");
  expect(h.last().msgKind).toBe(TURN_ERROR_KIND);
  h.answers.taken = true;
  expect(await h.resend("a1")).toBe("sent");
});

test("a prompt command runs again as the command, not as the text it expanded to", async () => {
  const h = setup();
  const command = { name: "review", args: "the diff" };
  h.store.addPendingPrompt(
    "s1",
    "/review the diff",
    "followUp",
    "c1",
    [],
    command,
  );
  // omp's message carries the expansion.
  h.apply(user("u1", "Review the diff with care.", "c1"), error("a1"));
  expect(await h.resend("a1")).toBe("sent");
  expect(h.sent[0]).toMatchObject({ text: "/review the diff", command });
  // Its echo reads as typed, and is still the same prompt.
  expect(await h.resend("a1")).toBe("gone");
});

test("after a reload the typed text names the command again, where the session runs it", async () => {
  const frames = [user("u1", "/skill:tdd a parser"), error("a1")];
  const listed: UplinkFrame = {
    t: "commands",
    sessionId: "s1",
    commands: [{ name: "skill:tdd", source: "skill" }],
  };
  const h = setup();
  h.apply(listed, ...frames);
  expect(await h.resend("a1")).toBe("sent");
  expect(h.sent[0]).toMatchObject({
    text: "/skill:tdd a parser",
    command: { name: "skill:tdd", args: "a parser" },
  });
  expect(h.last().promptCommand).toEqual({
    name: "skill:tdd",
    args: "a parser",
  });

  // Not a command here: plain text, as the composer sends it.
  const unlisted = setup();
  unlisted.apply(...frames);
  expect(await unlisted.resend("a1")).toBe("sent");
  expect(unlisted.sent[0]).not.toHaveProperty("command");
  const without = setup({ ...META, controls: [] });
  without.apply(listed, ...frames);
  expect(await without.resend("a1")).toBe("sent");
  expect(without.sent[0]).not.toHaveProperty("command");
});

const photo = (file?: Blob): SentImage => ({
  url: "blob:one",
  name: "one.png",
  mimeType: "image/png",
  size: 3,
  ...(file === undefined ? {} : { file }),
});

test("photos this phone still has go up again, its own copies and the host's", async () => {
  const h = setup();
  const own = photo(new Blob(["own"]));
  h.store.addPendingPrompt("s1", "what breed?", "followUp", "c1", [own]);
  h.apply(user("u1", "what breed?", "c1"));
  // The host's copy takes the bubble's image over.
  const init: UplinkFrame = {
    t: "mediaInit",
    sessionId: "s1",
    mediaId: "u1:0",
    anchor: { kind: "message", msgId: "u1" },
    mimeType: "image/png",
    size: 4,
    totalChunks: 1,
  };
  h.apply(init, error("a1"));
  expect(await h.resend("a1")).toBe("sent");
  expect(h.uploaded).toEqual(["one.png:image/png:own"]);
  expect(h.sent[0]?.attachments).toEqual(["res-1"]);
  expect(h.last().media?.map((m) => m.dataUrl)).toEqual(["blob:one"]);
  expect(h.last().attached).toBe("here");

  // After a reload the bytes are the host's, as a data: URL.
  const later = setup();
  later.apply(
    user("u1", "what breed?"),
    init,
    {
      t: "mediaChunk",
      sessionId: "s1",
      mediaId: "u1:0",
      index: 0,
      data: btoa("host"),
    },
    error("a1"),
  );
  expect(await later.resend("a1")).toBe("sent");
  expect(later.uploaded).toEqual(["image:image/png:host"]);
  expect(later.answers.asked).toBe(0);
});

test("photos this phone no longer has: it asks before it sends the text alone, and has nothing to send without a text", async () => {
  const h = setup();
  const lost = (msgId: string): UplinkFrame => ({
    t: "mediaInit",
    sessionId: "s1",
    mediaId: `${msgId}:0`,
    anchor: { kind: "message", msgId },
    mimeType: "image/png",
    size: 4,
    totalChunks: 1,
    deferred: true,
  });
  h.apply(user("u1", "what breed?"), lost("u1"), error("a1"));
  h.apply(user("u2", ""), lost("u2"), error("a2"));
  expect(await h.resend("a2")).toBe("photos-lost");
  expect(h.answers.asked).toBe(0);
  expect(await h.resend("a1")).toBe("cancelled");
  expect(h.sent).toEqual([]);
  h.answers.confirm = true;
  expect(await h.resend("a1")).toBe("sent");
  expect(h.sent[0]).not.toHaveProperty("attachments");
  expect(h.last().media).toBeUndefined();
});

test("a file or video the host saved goes again as the note that names it, not as a second upload", async () => {
  const h = setup();
  const text =
    "watch this\n\n[Attached video: /tmp/a.mp4 (video/mp4, 12.0 KB)]";
  h.store.addPendingPrompt("s1", "watch this", "followUp", "c1", [
    { url: "blob:v", name: "a.mp4", mimeType: "video/mp4", size: 9 },
  ]);
  h.apply(user("u1", text, "c1"), error("a1"));
  expect(await h.resend("a1")).toBe("sent");
  expect(h.uploaded).toEqual([]);
  expect(h.sent[0]).toMatchObject({ text });
  expect(h.answers.asked).toBe(0);
});

test("a command sent with a file asks before it runs again without it, though omp's row of a skill names none", async () => {
  const noted = "Review it.\n\n[Attached file: /tmp/a.csv (text/csv, 2.0 KB)]";
  for (const [name, row] of [
    ["skill:review", "/skill:review"],
    ["review", noted],
  ] as const) {
    const h = setup();
    const command = { name, args: "" };
    h.store.addPendingPrompt("s1", `/${name}`, "steer", "c1", [], command, 1);
    h.apply(user("u1", row, "c1"), error("a1"));
    expect(await h.resend("a1")).toBe("cancelled");
    expect(h.sent).toEqual([]);
    h.answers.confirm = true;
    expect(await h.resend("a1")).toBe("sent");
    expect(h.sent[0]).toMatchObject({ text: `/${name}`, command });
    // It went without the file: failing again, it has nothing more to ask.
    const { clientId } = h.sent[0] ?? {};
    h.apply(user("u2", row, clientId), error("a2"));
    expect(await h.resend("a2")).toBe("sent");
    expect(h.answers.asked).toBe(2);
  }
});

test("a command's photos and videos go up again without a question; a file beside them asks", async () => {
  const command = { name: "skill:look", args: "" };
  const video: SentImage = {
    url: "blob:v",
    name: "a.mp4",
    mimeType: "video/mp4",
    size: 3,
    file: new Blob(["vid"]),
  };
  const shown = [photo(new Blob(["own"])), video];
  for (const [attachments, outcome, uploads] of [
    [2, "sent", 2],
    [3, "cancelled", 0],
  ] as const) {
    const h = setup();
    h.store.addPendingPrompt(
      "s1",
      "/skill:look",
      "followUp",
      "c1",
      shown,
      command,
      attachments,
    );
    h.apply(user("u1", "/skill:look", "c1"), error("a1"));
    expect(await h.resend("a1")).toBe(outcome);
    expect(h.uploaded).toHaveLength(uploads);
  }
});

test("a prompt put back after a reload and then found in omp still knows its attachments are gone", async () => {
  const h = setup();
  h.store.addPendingPrompt("s1", "what breed?", "followUp", "c1", [photo()]);
  const later = setup(META, h.storage);
  later.apply(user("u1", "what breed?", "c1"), error("a1"));
  expect(await later.resend("a1")).toBe("cancelled");
  expect(later.sent).toEqual([]);

  // A plain prompt's row names its files: nothing is lost.
  h.store.addPendingPrompt("s1", "sum it", "followUp", "c2", [], undefined, 1);
  const noted = setup(META, h.storage);
  const text = "sum it\n\n[Attached file: /tmp/a.csv (text/csv, 2.0 KB)]";
  noted.apply(user("u2", text, "c2"), error("a2"));
  expect(await noted.resend("a2")).toBe("sent");
  expect(noted.sent[0]).toMatchObject({ text });
  expect(noted.answers.asked).toBe(0);
});

test("an ended session sends nothing again", async () => {
  const h = setup();
  h.apply(user("u1", "go"), error("a1"), { t: "bye", sessionId: "s1" });
  expect(await h.resend("a1")).toBe("gone");
  expect(h.sent).toEqual([]);
});

// ---- The session list ----------------------------------------------------------

const footer = (
  streaming: boolean,
  busy?: "compacting" | "retrying",
): UplinkFrame => ({
  t: "state",
  sessionId: "s1",
  model: "m",
  streaming,
  title: "",
  ...(busy === undefined ? {} : { busy }),
});

test("a session at rest on a failed turn pulses as an error, not as finished", () => {
  const failed = [user("u1", "go"), error("a1")];
  const pulse = (
    frames: readonly UplinkFrame[],
    echoes: readonly MessageEntry[] = [],
  ) => {
    const transcript = buildTranscript(frames);
    transcript.entries.push(...echoes);
    return sessionPulseFor(transcript, true, false);
  };
  expect(pulse([...failed, footer(false)])).toBe("error");
  // omp works again, or on the context: the orb says it.
  expect(pulse([...failed, footer(true)])).toBeNull();
  expect(pulse([...failed, footer(false, "compacting")])).toBeNull();
  // A prompt omp has not taken in leaves the session where it was.
  expect(pulse(failed, [echo("again")])).toBe("error");
  expect(
    pulse(failed, [echo("again", { pending: undefined, failed: true })]),
  ).toBe("error");
  // One it took in and answered does not.
  expect(
    pulse([...failed, user("u2", "again"), msg("assistant", "a2", "Done.")]),
  ).toBe("done");
  // A question still comes first.
  expect(sessionPulseFor(buildTranscript(failed), true, true)).toBe("question");
});
