import { expect, test } from "bun:test";
import { COLLAB_PROTO } from "@oh-my-pi/pi-wire";
import {
  AGENT_TRANSCRIPT_MAX_ROWS,
  AgentTranscriptFrame,
  type DownlinkFrame,
  type MsgFrame,
  type Scheduler,
  type SessionMeta,
  TRANSCRIPT_PAGE_CHARS,
  type ToolFrame,
  type UplinkFrame,
  transcriptRowKey,
} from "@omp-remote/protocol";
import {
  CollabAdapter,
  CollabHostFrameSchema,
  type CollabSessionSink,
  CollabTranslator,
} from "../src/collab";
import type { GuestSocket, GuestSocketFactory } from "../src/collab/guest";
import type { AgentDiagnostic } from "../src/diagnostics";

// --- AES-256-GCM helpers mirroring the wire format: [4B peerId=0][12B IV][ct+tag] ---
async function importKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
async function sealJson(key: CryptoKey, obj: unknown): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pt = new Uint8Array(new TextEncoder().encode(JSON.stringify(obj)));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, pt),
  );
  const env = new Uint8Array(4 + 12 + ct.byteLength);
  env.set(iv, 4);
  env.set(ct, 16);
  return env;
}
async function openEnvelope(key: CryptoKey, env: Uint8Array): Promise<unknown> {
  const iv = env.slice(4, 16);
  const ct = env.slice(16);
  const pt = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct),
  );
  return JSON.parse(new TextDecoder().decode(pt));
}

interface FakeSocket {
  factory: GuestSocketFactory;
  sent: Uint8Array[];
  open(): void;
  message(data: Uint8Array): void;
  close(reason: string): void;
  /** The guest closed this socket itself. */
  closed(): boolean;
}

function fakeSocket(): FakeSocket {
  let onOpen: (() => void) | undefined;
  let onMessage: ((data: unknown) => void) | undefined;
  let onClose: ((reason: string) => void) | undefined;
  let closed = false;
  const sent: Uint8Array[] = [];
  const socket: GuestSocket = {
    send: (data) => sent.push(data),
    close: () => {
      closed = true;
    },
    onOpen: (cb) => {
      onOpen = cb;
    },
    onClose: (cb) => {
      onClose = cb;
    },
    onMessage: (cb) => {
      onMessage = cb;
    },
    onError: () => {},
    ping: () => {},
    onPong: () => {},
  };
  return {
    factory: () => socket,
    sent,
    open: () => onOpen?.(),
    message: (data) => onMessage?.(data),
    close: (reason) => onClose?.(reason),
    closed: () => closed,
  };
}

class FakeScheduler implements Scheduler {
  readonly timers: (() => void)[] = [];
  /** Each timer's delay, by its callback. */
  readonly delays = new Map<() => void, number>();

  setTimer(fn: () => void, ms: number): () => void {
    this.timers.push(fn);
    this.delays.set(fn, ms);
    return () => {
      const index = this.timers.indexOf(fn);
      if (index >= 0) this.timers.splice(index, 1);
    };
  }

  setInterval(): () => void {
    return () => {};
  }

  fireNext(): void {
    const timer = this.timers.shift();
    if (!timer) throw new Error("no reconnect timer scheduled");
    timer();
  }
}

interface FakeService extends CollabSessionSink {
  emitted: UplinkFrame[];
  /** The registration's answers to phone fetches. */
  answers: AgentTranscriptFrame[];
  /** callId → the whole output the adapter handed over. */
  retained: Map<string, string>;
  /** Each change of what the adapter said of its room link (`relinking`). */
  relinks: boolean[];
  downlink(frame: DownlinkFrame): void;
  closed: boolean;
}

function fakeService(): FakeService {
  const emitted: UplinkFrame[] = [];
  const answers: AgentTranscriptFrame[] = [];
  const retained = new Map<string, string>();
  const relinks: boolean[] = [];
  let route: ((frame: DownlinkFrame) => void) | undefined;
  const svc: FakeService = {
    emitted,
    answers,
    retained,
    relinks,
    closed: false,
    downlink: (frame) => route?.(frame),
    registerCollabSession(_meta, onDownlink) {
      route = onDownlink;
      return {
        emit: (frame) => emitted.push(frame),
        snapshot: (frames) => emitted.push(...frames),
        answer: (frame) => answers.push(frame),
        close: () => {
          svc.closed = true;
        },
        retainToolOutput: (callId, text) => {
          retained.set(callId, text);
          return true;
        },
        reachable: () => {},
        relinking: (on) => {
          if (on !== (relinks.at(-1) ?? false)) relinks.push(on);
        },
      };
    },
    hasIpcSession: () => false,
  };
  return svc;
}

const META: SessionMeta = {
  id: "sess-x",
  cwd: "/tmp",
  project: "p",
  model: "m",
  title: "t",
  pid: 1,
  startedAt: 0,
};

/** omp's welcome to a guest, of a session that streams or not. */
const welcomeOf = (isStreaming = false, agents?: unknown[]) => ({
  t: "welcome",
  proto: COLLAB_PROTO,
  header: {},
  state: { isStreaming, cwd: "/tmp" },
  ...(agents ? { agents } : {}),
  entryCount: 0,
});

/** An adapter joined to a room; `service` holds what came after its welcome. */
async function startAdapter(
  diagnostic?: (event: AgentDiagnostic) => void,
  scheduler = new FakeScheduler(),
) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const token = crypto.getRandomValues(new Uint8Array(16));
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  const secret = new Uint8Array(48);
  secret.set(key, 0);
  secret.set(token, 32);
  const link = `${roomId}.${Buffer.from(secret).toString("base64url")}`;
  const ckey = await importKey(key);
  const socket = fakeSocket();
  const service = fakeService();
  const adapter = new CollabAdapter({
    meta: META,
    link,
    service,
    socketFactory: socket.factory,
    diagnostic,
    scheduler,
  });
  await adapter.start();
  socket.open();
  await adapter.settled();
  socket.message(await sealJson(ckey, welcomeOf()));
  await adapter.settled();
  service.emitted.length = 0;
  return { adapter, socket, service, ckey, token, scheduler };
}

test("the guest hello carries the control link write token", async () => {
  const { ckey, socket, token } = await startAdapter();
  const hello = await openEnvelope(ckey, socket.sent[0] ?? new Uint8Array());

  expect(hello).toEqual({
    t: "hello",
    proto: COLLAB_PROTO,
    name: "omp-remote",
    writeToken: Buffer.from(token).toString("base64url"),
  });
});

test("a room close rejoins and repeats the authenticated hello", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const token = crypto.getRandomValues(new Uint8Array(16));
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  const secret = new Uint8Array(48);
  secret.set(key, 0);
  secret.set(token, 32);
  const first = fakeSocket();
  const second = fakeSocket();
  const sockets = [first, second];
  const scheduler = new FakeScheduler();
  const secondCreated = Promise.withResolvers<void>();
  const adapter = new CollabAdapter({
    meta: META,
    link: `${roomId}.${Buffer.from(secret).toString("base64url")}`,
    service: fakeService(),
    socketFactory: () => {
      const socket = sockets.shift();
      if (!socket) throw new Error("unexpected socket creation");
      if (socket === second) secondCreated.resolve();
      return socket.factory("");
    },
    scheduler,
  });

  await adapter.start();
  first.open();
  await adapter.settled();
  first.close("room closed");
  await adapter.settled();
  scheduler.fireNext();
  await secondCreated.promise;
  second.open();
  await adapter.settled();

  const ckey = await importKey(key);
  expect(await openEnvelope(ckey, second.sent[0] ?? new Uint8Array())).toEqual({
    t: "hello",
    proto: COLLAB_PROTO,
    name: "omp-remote",
    writeToken: Buffer.from(token).toString("base64url"),
  });
});

test("a Stop sent while the guest rejoins reaches the room once it is back", async () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  const secret = new Uint8Array(48);
  secret.set(key, 0);
  const first = fakeSocket();
  const second = fakeSocket();
  const sockets = [first, second];
  const scheduler = new FakeScheduler();
  const service = fakeService();
  const secondCreated = Promise.withResolvers<void>();
  const adapter = new CollabAdapter({
    meta: META,
    link: `${roomId}.${Buffer.from(secret).toString("base64url")}`,
    service,
    socketFactory: () => {
      const socket = sockets.shift();
      if (!socket) throw new Error("unexpected socket creation");
      if (socket === second) secondCreated.resolve();
      return socket.factory("");
    },
    scheduler,
  });
  const ckey = await importKey(key);
  await adapter.start();
  first.open();
  first.message(await sealJson(ckey, welcomeOf()));
  await adapter.settled();
  first.close("room closed");
  await adapter.settled();

  service.downlink({ t: "interrupt", sessionId: META.id });
  scheduler.fireNext();
  await secondCreated.promise;
  second.open();
  await adapter.settled();
  // Not before the room took the guest in: it drops what comes earlier.
  expect(second.sent).toHaveLength(1);
  second.message(await sealJson(ckey, welcomeOf()));
  await adapter.settled();
  await adapter.settled();

  const opened = await Promise.all(
    second.sent.map((bytes) => openEnvelope(ckey, bytes)),
  );
  expect(opened.map((f) => (isTagged(f, "abort") ? "abort" : "other"))).toEqual(
    ["other", "abort"],
  );
  // Delivered, its hold no longer expires.
  expect(scheduler.timers).toHaveLength(0);
});

test("a Stop or answer that waits out its hold is dropped with a controlError", async () => {
  const { adapter, socket, service, scheduler } = await startAdapter();
  socket.close("room closed");
  await adapter.settled();
  // [reconnect, relink word]
  expect(scheduler.timers).toHaveLength(2);
  service.downlink({ t: "interrupt", sessionId: META.id });
  service.downlink({
    t: "interactionReply",
    sessionId: META.id,
    id: "ui-7",
    response: { kind: "ask", answers: ["yes"] },
  });
  // [reconnect, relink word, Stop's hold, answer's hold]
  const [, , stopExpiry, answerExpiry] = scheduler.timers;
  if (stopExpiry === undefined || answerExpiry === undefined)
    throw new Error("holds not scheduled");
  stopExpiry();
  answerExpiry();

  expect(service.emitted.filter((frame) => frame.t === "controlError")).toEqual(
    [
      {
        t: "controlError",
        sessionId: META.id,
        action: "interrupt",
        code: "control-failed",
        message:
          "Stop didn't reach the session: it was unreachable for 10 seconds. If it is still running, press Stop again.",
      },
      {
        t: "controlError",
        sessionId: META.id,
        action: "interactionReply",
        code: "control-failed",
        message:
          "Your answer didn't reach the session: it was unreachable for a minute. Answer again once it is back.",
      },
    ],
  );
  adapter.stop();
});

test("a question whose held answer expired is asked on the phone again when omp re-sends it", async () => {
  const { adapter, socket, service, scheduler, ckey } = await startAdapter();
  const ask = {
    t: "ui-request",
    request: { reqId: 9, kind: "select", title: "OK?", options: ["yes", "no"] },
  };
  socket.message(await sealJson(ckey, ask));
  await adapter.settled();
  socket.close("room closed");
  await adapter.settled();
  service.downlink({
    t: "interactionReply",
    sessionId: META.id,
    id: "ui-9",
    response: { kind: "ask", answers: ["yes"] },
  });
  // [reconnect, relink word, answer's hold]: the answer waits out its hold,
  // then the guest rejoins and omp asks again.
  const [reconnect, , answerExpiry] = scheduler.timers;
  if (reconnect === undefined || answerExpiry === undefined)
    throw new Error("timers not scheduled");
  answerExpiry();
  scheduler.fireNext();
  await adapter.settled();
  socket.open();
  await adapter.settled();
  socket.message(await sealJson(ckey, welcomeOf()));
  socket.message(await sealJson(ckey, ask));
  await adapter.settled();
  expect(
    service.emitted.filter((frame) => frame.t === "interaction"),
  ).toHaveLength(2);
  adapter.stop();
});

test("a typed answer omp cannot take goes back to the phone as the same question", async () => {
  const { adapter, socket, service, ckey } = await startAdapter();
  socket.message(
    await sealJson(ckey, {
      t: "ui-request",
      request: {
        reqId: 9,
        kind: "select",
        title: "OK?",
        options: ["yes", "no"],
      },
    }),
  );
  await adapter.settled();
  const sentBefore = socket.sent.length;
  service.downlink({
    t: "interactionReply",
    sessionId: META.id,
    id: "ui-9",
    response: { kind: "ask", answers: ["maybe later"] },
  });
  await adapter.settled();
  expect(socket.sent).toHaveLength(sentBefore);
  const asked = service.emitted.filter((frame) => frame.t === "interaction");
  expect(asked.map((frame) => frame.t === "interaction" && frame.id)).toEqual([
    "ui-9",
    "ui-9",
  ]);
  expect(
    service.emitted.filter((frame) => frame.t === "controlError"),
  ).toHaveLength(1);
  adapter.stop();
});

test("stopping the adapter drops a held Stop without a controlError", async () => {
  const { adapter, socket, service, scheduler } = await startAdapter();
  socket.close("room closed");
  await adapter.settled();
  service.downlink({ t: "interrupt", sessionId: META.id });
  // [reconnect, relink word, Stop's hold]
  expect(scheduler.timers).toHaveLength(3);
  adapter.stop();
  // Stopping cancels the hold with the reconnect: nothing is left to fire.
  expect(scheduler.timers).toHaveLength(0);
  expect(service.emitted.some((frame) => frame.t === "controlError")).toBe(
    false,
  );
});

test("host frames translate to uplink frames relayed through the service", async () => {
  const { adapter, socket, service, ckey } = await startAdapter();
  socket.message(
    await sealJson(ckey, {
      t: "state",
      state: {
        isStreaming: true,
        cwd: "/tmp",
        model: { id: "opus", name: "Claude Opus 4.8", provider: "anthropic" },
        contextUsage: { percent: 5 },
      },
    }),
  );
  socket.message(
    await sealJson(ckey, {
      t: "ui-request",
      request: {
        reqId: 9,
        kind: "select",
        title: "OK?",
        options: ["yes", "no"],
      },
    }),
  );
  await adapter.settled();

  const state = service.emitted.find(
    (f): f is Extract<UplinkFrame, { t: "state" }> => f.t === "state",
  );
  expect(state?.model).toBe("Claude Opus 4.8");
  const interaction = service.emitted.find(
    (f): f is Extract<UplinkFrame, { t: "interaction" }> =>
      f.t === "interaction",
  );
  expect(interaction?.id).toBe("ui-9");
});

test("a tool output the card cuts is handed to the service, and the end says so", async () => {
  const { adapter, socket, service, ckey } = await startAdapter();
  const text = Array.from({ length: 40 }, (_, i) => `row ${i}`).join("\n");
  for (const event of [
    { type: "tool_execution_start", toolName: "bash", args: {} },
    {
      type: "tool_execution_end",
      toolName: "bash",
      result: { content: [{ type: "text", text }] },
    },
  ])
    socket.message(
      await sealJson(ckey, {
        t: "event",
        event: { ...event, toolCallId: "c1" },
      }),
    );
  await adapter.settled();

  expect(service.retained.get("c1")).toBe(text);
  expect(service.emitted.at(-1)).toMatchObject({
    t: "tool",
    phase: "end",
    callId: "c1",
    truncated: true,
  });
});

test("a downlink interaction reply is sealed back to the room as a ui-response", async () => {
  const { adapter, socket, service, ckey } = await startAdapter();
  socket.message(
    await sealJson(ckey, {
      t: "ui-request",
      request: {
        reqId: 9,
        kind: "select",
        title: "OK?",
        options: ["yes", "no"],
      },
    }),
  );
  await adapter.settled();

  service.downlink({
    t: "interactionReply",
    sessionId: META.id,
    id: "ui-9",
    response: { kind: "ask", answers: ["yes"] },
  });
  await adapter.settled();

  const opened = await Promise.all(
    socket.sent.map((bytes) => openEnvelope(ckey, bytes)),
  );
  expect(opened.find((f) => isTagged(f, "ui-response"))).toEqual({
    t: "ui-response",
    reqId: 9,
    value: "yes",
  });
  expect(opened.some((f) => isTagged(f, "hello"))).toBe(true); // the guest's first frame is always the handshake
});

test("a room close keeps the session registered while scheduling a rejoin", async () => {
  const { adapter, scheduler, service, socket } = await startAdapter();
  socket.close("room closed");
  await adapter.settled();

  // [reconnect, relink word]
  expect(scheduler.timers).toHaveLength(2);
  expect(service.emitted.some((f) => f.t === "bye")).toBe(false);
  expect(service.closed).toBe(false);
});

test("Collab socket lifecycle diagnostics omit raw close reasons and room links", async () => {
  const diagnostics: AgentDiagnostic[] = [];
  const { adapter, socket } = await startAdapter((event) =>
    diagnostics.push(event),
  );
  socket.close("PRIVATE_CLOSE_REASON wss://relay.example/r/room#secret-token");
  await adapter.settled();

  expect(diagnostics).toEqual([
    {
      event: "collab_session_opened",
      sessionId: META.id,
    },
    {
      event: "collab_session_closed",
      sessionId: META.id,
      code: "transport-closed",
    },
  ]);
  expect(JSON.stringify(diagnostics)).not.toContain("PRIVATE_CLOSE_REASON");
  expect(JSON.stringify(diagnostics)).not.toContain("relay.example");
  expect(JSON.stringify(diagnostics)).not.toContain("secret-token");
});

const MAIN_AGENT = {
  id: "main",
  displayName: "main",
  kind: "main",
  status: "running",
  hasSessionFile: true,
  createdAt: 1,
  lastActivity: 2,
};
const EXPLORE = {
  ...MAIN_AGENT,
  id: "0-Explore",
  displayName: "Explore",
  kind: "sub",
  parentId: "main",
};

/** Session-file lines (JSONL), as omp writes them. */
function jsonl(...entries: unknown[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}
/** A message entry; the fixtures below form one branch, each a child of the
 *  one before. */
function sessionEntry(
  id: string,
  message: Record<string, unknown>,
  parentId: string | null = null,
) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-11-15T10:00:00.000Z",
    message,
  };
}
const SUB_HEADER = {
  type: "session",
  version: 3,
  id: "sub-1",
  timestamp: "2026-11-15T10:00:00.000Z",
  cwd: "/tmp",
};
// Not ASCII: offsets count UTF-8 bytes, not characters.
const ASSIGNMENT = sessionEntry("e1", {
  role: "user",
  content: "Map the upload path \u2014 \u00fcn\u00efc\u00f6de",
  timestamp: 1_000,
});
const READ_CALL = sessionEntry(
  "e2",
  {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-1",
        name: "read",
        arguments: { path: "src/upload.ts" },
        intent: "Reading the upload code",
      },
    ],
    stopReason: "toolUse",
    timestamp: 2_000,
  },
  "e1",
);
const READ_RESULT = sessionEntry(
  "e3",
  {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text: "export function upload() {}" }],
    isError: false,
    timestamp: 3_000,
  },
  "e2",
);
const REPLY = sessionEntry(
  "e4",
  {
    role: "assistant",
    content: [{ type: "text", text: "Uploads go through upload()." }],
    stopReason: "stop",
    timestamp: 4_000,
  },
  "e3",
);
const GREP_CALL = sessionEntry(
  "e5",
  {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        id: "call-2",
        name: "grep",
        arguments: { pattern: "chunk" },
        intent: "Finding the chunker",
      },
    ],
    stopReason: "toolUse",
    timestamp: 5_000,
  },
  "e4",
);
const GREP_RESULT = sessionEntry(
  "e6",
  {
    role: "toolResult",
    toolCallId: "call-2",
    toolName: "grep",
    content: [{ type: "text", text: "src/chunk.ts:3" }],
    isError: false,
    timestamp: 6_000,
  },
  "e5",
);

/** A user message in the room's history. */
const said = (id: string, text: string, parentId?: string) =>
  sessionEntry(
    id,
    { role: "user", content: text, timestamp: 1_000 },
    parentId ?? null,
  );

/** The rows the main transcript shows for `entries` in a snapshot: one per
 *  message or call, in its latest form. */
function snapshotRows(entries: unknown[]): (MsgFrame | ToolFrame)[] {
  const rows = new Map<string, MsgFrame | ToolFrame>();
  const frames = new CollabTranslator(META.id).host(
    CollabHostFrameSchema.parse({ t: "snapshot-chunk", final: false, entries }),
  );
  for (const frame of frames)
    if (frame.t === "msg" || frame.t === "tool")
      rows.set(transcriptRowKey(frame), frame);
  return [...rows.values()];
}

test("the rows of a snapshot wait for its last chunk, and one cut off before it changes nothing", async () => {
  const { adapter, socket, service, ckey } = await startAdapter();
  const host = async (frame: unknown) => {
    socket.message(await sealJson(ckey, frame));
    await adapter.settled();
  };
  const chunk = (final: boolean, ...entries: unknown[]) => ({
    t: "snapshot-chunk",
    final,
    entries,
  });
  const shown = () =>
    service.emitted.flatMap((f) => (f.t === "msg" ? [f.text] : []));
  await host(chunk(false, said("e1", "cut off")));
  expect(shown()).toEqual([]);
  // The host starts over: what it had sent goes.
  await host(welcomeOf());
  await host(chunk(false, said("e1", "first")));
  expect(shown()).toEqual([]);
  await host(chunk(true, said("e2", "second", "e1")));
  expect(shown()).toEqual(["first", "second"]);
});

/** Step the event loop until `done` holds, or a bound passes. */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let step = 0; step < 200 && !(await done()); step++) {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

/** An adapter in a room whose agents are the main one and Explore, with
 *  helpers to drive a subagent transcript fetch. */
async function transcriptRoom(exploreStatus = "running") {
  const room = await startAdapter();
  const { adapter, socket, service, ckey } = room;
  const host = async (frame: unknown) => {
    socket.message(await sealJson(ckey, frame));
    await adapter.settled();
  };
  await host({
    t: "welcome",
    proto: COLLAB_PROTO,
    header: {},
    state: { isStreaming: true, cwd: "/tmp" },
    agents: [MAIN_AGENT, { ...EXPLORE, status: exploreStatus }],
    entryCount: 0,
  });
  // The `agents` frame's interval ends: only transcript timers are left.
  room.scheduler.fireNext();
  /** The guest's `fetch-transcript` requests so far. */
  const requests = async () => {
    await adapter.settled();
    const sent = await Promise.all(
      socket.sent.map((bytes) => openEnvelope(ckey, bytes)),
    );
    return sent.filter((frame) => isTagged(frame, "fetch-transcript"));
  };
  const requested = (count: number) =>
    until(async () => (await requests()).length === count);
  const reply = (
    reqId: number,
    text: string,
    newSize: number,
    file?: { dev?: string; ino?: string; birthtimeNs?: string },
  ) =>
    host({
      t: "transcript",
      reqId,
      text,
      newSize,
      ...(file ? { file } : {}),
    });
  const fetch = (reqId: string, agentId = "0-Explore") =>
    service.downlink({
      t: "agentTranscriptFetch",
      sessionId: META.id,
      agentId,
      reqId,
    });
  const answered = (count: number) =>
    until(() => service.answers.length === count);
  return {
    ...room,
    host,
    requests,
    requested,
    reply,
    fetch,
    answered,
  };
}

/** UTF-8 bytes of session-file text: omp's offsets count them. */
function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
/** The guest's `fetch-transcript` for `fromByte` of an agent's file. */
function fetchOf(reqId: number, fromByte: number, agentId = "0-Explore") {
  return { t: "fetch-transcript", reqId, agentId, fromByte };
}
/** The same read, on from the end of a whole line (omp 19.4.8+ checks one
 *  still ends there). */
function atLine(reqId: number, fromByte: number, agentId = "0-Explore") {
  return { ...fetchOf(reqId, fromByte, agentId), atRecordStart: true };
}
/** What a guest asks first to learn a file's size: omp answers a read past
 *  the end with it. */
const PROBE = Number.MAX_SAFE_INTEGER;
/** The most bytes omp sends in one `transcript` reply (its
 *  `TRANSCRIPT_READ_CAP`), which its refusal of a longer line names. */
const TRANSCRIPT_REPLY_CAP = 4 * 1024 * 1024;

test("a subagent's transcript is paged to the end of its file, every call settled, and a fetch again reads only what was added", async () => {
  const room = await transcriptRoom();
  const { requests, requested, reply, fetch, answered, service } = room;
  const page1 = jsonl(SUB_HEADER, ASSIGNMENT, READ_CALL);
  const page2 = jsonl(READ_RESULT, REPLY);

  fetch("r1");
  await requested(1);
  // The file is short: it is read from its start.
  const end1 = bytes(page1 + page2);
  await reply(1, "", end1);
  await requested(2);
  // omp's per-reply cap cut the file after the call: more follows.
  await reply(2, page1, bytes(page1));
  await requested(3);
  await reply(3, page2, end1);
  await requested(4);
  await reply(4, "", end1);
  await answered(1);
  expect(await requests()).toEqual([
    fetchOf(1, PROBE),
    fetchOf(2, 0),
    atLine(3, bytes(page1)),
    atLine(4, end1),
  ]);
  const firstRows = snapshotRows([ASSIGNMENT, READ_CALL, READ_RESULT, REPLY]);
  expect(service.answers).toEqual([
    {
      t: "agentTranscript",
      sessionId: META.id,
      agentId: "0-Explore",
      reqId: "r1",
      frames: firstRows,
      older: false,
    },
  ]);
  // The call that started on one page ended on the next, titled by its start.
  expect(firstRows.filter((row) => row.t === "tool")).toMatchObject([
    {
      callId: "call-1",
      phase: "end",
      status: "done",
      title: "Reading the upload code",
    },
  ]);
  expect(AgentTranscriptFrame.safeParse(service.answers[0]).success).toBe(true);

  // The subagent writes on: a call, then a line it has not finished.
  const added = jsonl(GREP_CALL);
  const unfinished = JSON.stringify(GREP_RESULT).slice(0, 40);
  fetch("r2");
  await requested(5);
  await reply(5, added + unfinished, end1 + bytes(added + unfinished));
  await answered(2);
  // One read, from where the last fetch stopped; the unfinished line waits.
  expect((await requests()).slice(4)).toEqual([atLine(5, end1)]);
  const [grepStart] = snapshotRows([GREP_CALL]);
  expect(service.answers[1]).toMatchObject({
    reqId: "r2",
    // Its call has no result yet, and its agent runs: it runs on.
    frames: [...firstRows, { ...grepStart, phase: "end", status: "running" }],
    older: false,
  });

  const end2 = end1 + bytes(added);
  const rest = jsonl(GREP_RESULT);
  fetch("r3");
  await requested(6);
  await reply(6, rest, end2 + bytes(rest));
  await requested(7);
  await reply(7, "", end2 + bytes(rest));
  await answered(3);
  expect((await requests()).slice(5)).toEqual([
    atLine(6, end2),
    atLine(7, end2 + bytes(rest)),
  ]);
  expect(service.answers[2]?.frames).toEqual(
    snapshotRows([
      ASSIGNMENT,
      READ_CALL,
      READ_RESULT,
      REPLY,
      GREP_CALL,
      GREP_RESULT,
    ]),
  );
  room.adapter.stop();
});

test("a subagent transcript keeps its newest rows, ends a stopped agent's open call as interrupted, and is read anew once omp rewrote it", async () => {
  const room = await transcriptRoom("parked");
  const { requested, reply, fetch, answered, service } = room;
  const steps = Array.from({ length: AGENT_TRANSCRIPT_MAX_ROWS + 10 }, (_, i) =>
    sessionEntry(`u${i}`, { role: "user", content: `step ${i}`, timestamp: i }),
  );
  const file = jsonl(...steps, READ_CALL);
  const size = bytes(file);
  fetch("r1");
  await requested(1);
  await reply(1, "", size);
  await requested(2);
  await reply(2, file, size);
  await requested(3);
  await reply(3, "", size);
  await answered(1);
  const [first] = service.answers;
  expect(first?.older).toBe(true);
  expect(first?.frames).toHaveLength(AGENT_TRANSCRIPT_MAX_ROWS);
  // The 11 oldest of the 161 rows are left out.
  expect(first?.frames[0]).toMatchObject({ t: "msg", msgId: "u11" });
  expect(first?.frames.at(-1)).toMatchObject({
    t: "tool",
    callId: "call-1",
    phase: "end",
    status: "interrupted",
  });

  // The file is shorter than what was read: omp rewrote it.
  const rewritten = jsonl(ASSIGNMENT);
  const newSize = bytes(rewritten);
  fetch("r2");
  await requested(4);
  await reply(4, "", newSize);
  await requested(5);
  await reply(5, rewritten, newSize);
  await requested(6);
  await reply(6, "", newSize);
  await answered(2);
  expect((await room.requests()).slice(3)).toEqual([
    atLine(4, size),
    fetchOf(5, 0),
    atLine(6, newSize),
  ]);
  expect(service.answers[1]).toMatchObject({
    reqId: "r2",
    frames: snapshotRows([ASSIGNMENT]),
    older: false,
  });
  room.adapter.stop();
});

test("a read names the file omp said it came from, and omp's start-over answer reads the replacement anew", async () => {
  const room = await transcriptRoom("parked");
  const { requests, requested, reply, fetch, answered, service } = room;
  const first = { dev: "7", ino: "100", birthtimeNs: "1" };
  const second = { dev: "7", ino: "200", birthtimeNs: "2" };
  const file = jsonl(ASSIGNMENT, READ_CALL);
  const size = bytes(file);
  fetch("r1");
  await requested(1);
  await reply(1, "", size, first);
  await requested(2);
  await reply(2, file, size, first);
  await requested(3);
  await reply(3, "", size, first);
  await answered(1);

  // omp renamed a rewritten file over it. omp answers the read on from the
  // old file with nothing, whatever the new file's length.
  const rewritten = jsonl(READ_RESULT, REPLY);
  const newSize = bytes(rewritten);
  fetch("r2");
  await requested(4);
  await reply(4, "", 0);
  await requested(5);
  await reply(5, "", newSize, second);
  await requested(6);
  await reply(6, rewritten, newSize, second);
  await requested(7);
  await reply(7, "", newSize, second);
  await answered(2);
  const withFile = (frame: object, identity: object) => ({
    ...frame,
    file: identity,
  });
  expect((await requests()).slice(1)).toEqual([
    withFile(fetchOf(2, 0), first),
    withFile(atLine(3, size), first),
    withFile(atLine(4, size), first),
    // Its size and identity are learned again, then it is read from the start.
    fetchOf(5, PROBE),
    withFile(fetchOf(6, 0), second),
    withFile(atLine(7, newSize), second),
  ]);
  // Nothing read from the old file is left.
  expect(service.answers[1]).toMatchObject({
    reqId: "r2",
    frames: snapshotRows([READ_RESULT, REPLY]),
  });
  room.adapter.stop();
});

test("a subagent transcript the session cannot send is answered with why and no rows", async () => {
  const room = await transcriptRoom();
  const { host, requests, requested, reply, fetch, answered, service } = room;
  const failed = (reqId: string, error: string): AgentTranscriptFrame => ({
    t: "agentTranscript",
    sessionId: META.id,
    agentId: "0-Explore",
    reqId,
    frames: [],
    older: false,
    error,
  });

  // omp has no file for it.
  fetch("r1");
  await requested(1);
  await host({
    t: "transcript",
    reqId: 1,
    text: "",
    newSize: 0,
    error: "no transcript available",
  });
  await answered(1);
  expect(service.answers[0]).toEqual(failed("r1", "no transcript available"));

  // No reply within its deadline.
  fetch("r2");
  await requested(2);
  expect(room.scheduler.timers).toHaveLength(1);
  room.scheduler.fireNext();
  await answered(2);
  expect(service.answers[1]).toEqual(
    failed("r2", "The session did not send the transcript in time."),
  );
  // Its late reply is dropped: no second answer, no further read.
  await reply(2, jsonl(ASSIGNMENT), 500);
  expect(await requests()).toHaveLength(2);
  expect(service.answers).toHaveLength(2);

  // The guest leaves the room while it waits.
  fetch("r3");
  await requested(3);
  room.socket.close("room closed");
  await answered(3);
  expect(service.answers[2]).toEqual(
    failed("r3", "The session went away while sending the transcript."),
  );
  // Until it is back, nothing can be read.
  fetch("r4");
  await answered(4);
  expect(service.answers[3]).toEqual(
    failed("r4", "The session is reconnecting. Try again in a moment."),
  );
  expect(await requests()).toHaveLength(3);
  room.adapter.stop();
});

/** A `task:subagent:progress` bus frame for Explore, `tokens` spent. */
function exploreProgress(tokens: number) {
  return {
    t: "bus",
    channel: "task:subagent:progress",
    data: {
      index: 0,
      agent: "Explore",
      task: "Map the upload path",
      progress: {
        index: 0,
        id: "0-Explore",
        agent: "Explore",
        status: "running",
        task: "Map the upload path",
        recentTools: [],
        recentOutput: [],
        toolCount: 1,
        requests: 1,
        tokens,
        cost: 0,
        durationMs: 10,
      },
    },
  };
}

test("subagent progress reaches the phone at most once a second, the latest at the end of each second; a new status goes at once, and nothing held outlives the session", async () => {
  const { adapter, socket, service, ckey, scheduler } = await startAdapter();
  const host = async (frame: unknown) => {
    socket.message(await sealJson(ckey, frame));
    await adapter.settled();
  };
  const sent = () =>
    service.emitted.flatMap((f) => (f.t === "agents" ? [f.agents] : []));
  await host({
    t: "welcome",
    proto: COLLAB_PROTO,
    header: {},
    state: { isStreaming: true, cwd: "/tmp" },
    agents: [MAIN_AGENT, EXPLORE],
    entryCount: 0,
  });
  expect(sent()).toHaveLength(1);

  // omp reports progress every 150 ms: within the second, nothing more goes.
  for (const tokens of [100, 200, 300]) await host(exploreProgress(tokens));
  expect(sent()).toHaveLength(1);
  // The second ends: the latest goes.
  scheduler.fireNext();
  expect(sent()).toHaveLength(2);
  expect(sent()[1]?.find((row) => row.id === "0-Explore")?.tokens).toBe(300);

  // A status change goes at once, with the latest progress.
  await host(exploreProgress(400));
  await host({
    t: "agents",
    agents: [MAIN_AGENT, { ...EXPLORE, status: "idle" }],
  });
  expect(sent()).toHaveLength(3);
  expect(sent()[2]?.find((row) => row.id === "0-Explore")).toMatchObject({
    status: "idle",
    tokens: 400,
  });
  // A second with nothing new sends nothing at its end.
  scheduler.fireNext();
  expect(sent()).toHaveLength(3);
  expect(scheduler.timers).toHaveLength(0);

  // Progress after a quiet second goes at once; the next is held, and the
  // session's end drops it.
  await host(exploreProgress(500));
  await host(exploreProgress(600));
  expect(sent()).toHaveLength(4);
  await host({ t: "bye", reason: "session ended" });
  expect(scheduler.timers).toHaveLength(0);
  expect(sent()).toHaveLength(4);
  adapter.stop();
});

test("a subagent transcript reply carries its newest rows within the page budget, the newest however large, and says older ones were left out", async () => {
  const room = await transcriptRoom();
  const { requested, reply, fetch, answered, service } = room;
  // Forty replies, about twice the budget, then one larger than all of it.
  const replies = Array.from({ length: 41 }, (_, i) =>
    sessionEntry(`a${i}`, {
      role: "assistant",
      content: [
        {
          type: "text",
          text:
            i < 40
              ? `${i} ${"x".repeat(3000)}`
              : `${i} ${"y".repeat(TRANSCRIPT_PAGE_CHARS)}`,
        },
      ],
      stopReason: "stop",
      timestamp: i,
    }),
  );
  const file = jsonl(...replies.slice(0, 40));
  fetch("r1");
  await requested(1);
  await reply(1, "", bytes(file));
  await requested(2);
  await reply(2, file, bytes(file));
  await requested(3);
  await reply(3, "", bytes(file));
  await answered(1);
  const first = service.answers[0];
  const frames = first?.frames ?? [];
  expect(first?.older).toBe(true);
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.length).toBeLessThan(40);
  expect(
    frames.reduce((sum, frame) => sum + JSON.stringify(frame).length, 0),
  ).toBeLessThanOrEqual(TRANSCRIPT_PAGE_CHARS);
  // The newest, in order, up to the last.
  expect(
    frames.map((frame) => frame.t === "msg" && frame.text.split(" ")[0]),
  ).toEqual(
    Array.from(
      { length: frames.length },
      (_, i) => `${40 - frames.length + i}`,
    ),
  );

  // One reply larger than the budget goes alone.
  const huge = jsonl(replies[40]);
  const end = bytes(file + huge);
  fetch("r2");
  await requested(4);
  await reply(4, huge, end);
  await requested(5);
  await reply(5, "", end);
  await answered(2);
  expect(service.answers[1]?.older).toBe(true);
  expect(
    service.answers[1]?.frames.map((frame) => frame.t === "msg" && frame.text),
  ).toEqual([`40 ${"y".repeat(TRANSCRIPT_PAGE_CHARS)}`]);
  room.adapter.stop();
});

test("two fetches of one subagent at once read its file in turn: the second reads on from where the first stopped", async () => {
  const room = await transcriptRoom();
  const { requests, requested, reply, fetch, answered, service } = room;
  const page = jsonl(SUB_HEADER, ASSIGNMENT, READ_CALL);
  const more = jsonl(READ_RESULT);
  fetch("r1");
  fetch("r2");
  await requested(1);
  await reply(1, "", bytes(page));
  await requested(2);
  await reply(2, page, bytes(page));
  await requested(3);
  await reply(3, "", bytes(page));
  await answered(1);
  // The subagent wrote on before the second read.
  await requested(4);
  await reply(4, more, bytes(page + more));
  await requested(5);
  await reply(5, "", bytes(page + more));
  await answered(2);

  expect(await requests()).toEqual([
    fetchOf(1, PROBE),
    fetchOf(2, 0),
    atLine(3, bytes(page)),
    atLine(4, bytes(page)),
    atLine(5, bytes(page + more)),
  ]);
  expect(service.answers.map((answer) => answer.reqId)).toEqual(["r1", "r2"]);
  expect(service.answers[1]?.frames).toEqual(
    snapshotRows([ASSIGNMENT, READ_CALL, READ_RESULT]),
  );
  room.adapter.stop();
});

test("past 16 subagents, the transcript fetched least recently is forgotten and read anew on its next fetch", async () => {
  const room = await transcriptRoom();
  const { requests, requested, reply, fetch, answered } = room;
  const file = jsonl(ASSIGNMENT);
  const size = bytes(file);
  let reqId = 0;
  for (let agent = 0; agent <= 16; agent++) {
    fetch(`first-${agent}`, `a${agent}`);
    for (const text of ["", file, ""]) {
      reqId++;
      await requested(reqId);
      await reply(reqId, text, size);
    }
  }
  await answered(17);

  // The newest is still read on from where it stopped.
  fetch("again-16", "a16");
  await requested(reqId + 1);
  expect((await requests()).at(-1)).toEqual(atLine(reqId + 1, size, "a16"));
  reqId++;
  await reply(reqId, "", size);
  await answered(18);
  // The first, forgotten, starts over from its size.
  fetch("again-0", "a0");
  await requested(reqId + 1);
  expect((await requests()).at(-1)).toEqual(fetchOf(reqId + 1, PROBE, "a0"));
  room.adapter.stop();
});

test("a first fetch of a long transcript reads only its tail, and an entry too large for omp to send is skipped", async () => {
  const room = await transcriptRoom();
  const { host, requests, requested, reply, fetch, answered, service } = room;
  const size = 50 * 1024 * 1024;
  fetch("r1");
  await requested(1);
  await reply(1, "", size);
  await requested(2);
  const from = (await requests())[1];
  const tailStart =
    typeof from === "object" &&
    from !== null &&
    "fromByte" in from &&
    typeof from.fromByte === "number"
      ? from.fromByte
      : Number.NaN;
  // Far nearer the end than the start.
  expect(tailStart).toBeGreaterThan(size - TRANSCRIPT_REPLY_CAP);
  // The read starts inside a line: the rest of it is not an entry.
  const lines = jsonl(ASSIGNMENT, READ_CALL);
  await reply(2, `ment."}]}}\n${lines}`, size);
  await requested(3);
  await reply(3, "", size);
  await answered(1);
  expect(service.answers[0]).toMatchObject({
    reqId: "r1",
    frames: snapshotRows([ASSIGNMENT, READ_CALL]).map((row) =>
      row.t === "tool" ? { ...row, phase: "end", status: "running" } : row,
    ),
    // What comes before the tail was not read.
    older: true,
  });

  // The subagent wrote a line longer than omp sends in one reply, then
  // replied: omp refuses the line, and the read moves past it.
  fetch("r2");
  await requested(4);
  await host({
    t: "transcript",
    reqId: 4,
    text: "",
    newSize: size,
    error: `transcript entry exceeds transcript fetch cap (${TRANSCRIPT_REPLY_CAP} bytes)`,
  });
  await requested(5);
  const rest = `${"z".repeat(100)}"}]}}\n${jsonl(REPLY)}`;
  const end = size + TRANSCRIPT_REPLY_CAP + bytes(rest);
  await reply(5, rest, end);
  await requested(6);
  await reply(6, "", end);
  await answered(2);
  expect((await requests()).slice(3)).toEqual([
    atLine(4, size),
    fetchOf(5, size + TRANSCRIPT_REPLY_CAP),
    atLine(6, end),
  ]);
  expect(service.answers[1]?.error).toBeUndefined();
  expect(service.answers[1]?.frames.at(-1)).toEqual(snapshotRows([REPLY])[0]);
  room.adapter.stop();
});

/** omp's error to a guest it shed, and to each frame that guest sends until
 *  it says `hello` again (omp 18.18.7+). */
const RESYNC = {
  t: "error",
  message: "the host discarded your backlog; rejoin to resync",
  resync: true,
};

/** A frame's tag, to compare what the guest sent. */
function tagOf(frame: unknown): unknown {
  return typeof frame === "object" && frame !== null && "t" in frame
    ? frame.t
    : undefined;
}

/** An adapter joined to a room whose snapshot is a prompt and its reply,
 *  with question 9 open (`joined` false: its hello is still unanswered). Each socket the guest opens is kept, the latest
 *  last; `clock.now` is the adapter's clock. */
async function shedRoom(joined = true) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const secret = new Uint8Array(48);
  secret.set(key, 0);
  secret.set(crypto.getRandomValues(new Uint8Array(16)), 32);
  const roomId = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("base64url");
  const ckey = await importKey(key);
  const clock = { now: 0 };
  const sockets: FakeSocket[] = [];
  const scheduler = new FakeScheduler();
  const service = fakeService();
  const diagnostics: AgentDiagnostic[] = [];
  const adapter = new CollabAdapter({
    meta: META,
    link: `${roomId}.${Buffer.from(secret).toString("base64url")}`,
    service,
    socketFactory: (url) => {
      const socket = fakeSocket();
      sockets.push(socket);
      return socket.factory(url);
    },
    scheduler,
    diagnostic: (event) => diagnostics.push(event),
    now: () => clock.now,
  });
  const latest = (): FakeSocket => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error("no socket created");
    return socket;
  };
  const open = async () => {
    latest().open();
    await adapter.settled();
  };
  const host = async (frame: unknown) => {
    latest().message(await sealJson(ckey, frame));
    await adapter.settled();
  };
  /** What the guest sent on socket `index`, the latest by default. */
  const sent = (index = sockets.length - 1) =>
    Promise.all(
      (sockets[index]?.sent ?? []).map((bytes) => openEnvelope(ckey, bytes)),
    );
  /** omp's answer to a hello: the welcome, the snapshot, the open question. */
  const join = async () => {
    await host({
      t: "welcome",
      proto: COLLAB_PROTO,
      header: {},
      state: { isStreaming: false, cwd: "/tmp" },
      entryCount: 2,
    });
    await host({
      t: "snapshot-chunk",
      final: true,
      entries: [ASSIGNMENT, REPLY],
    });
    await host({
      t: "ui-request",
      request: {
        reqId: 9,
        kind: "select",
        title: "OK?",
        options: ["yes", "no"],
      },
    });
  };
  const resyncs = () =>
    diagnostics.flatMap((event) =>
      event.event === "collab_session_resync" ? [event.code] : [],
    );
  await adapter.start();
  await open();
  if (joined) await join();
  return {
    adapter,
    diagnostics,
    sockets,
    scheduler,
    service,
    clock,
    open,
    host,
    sent,
    join,
    resyncs,
  };
}

test("a resync error makes the guest say hello again on its socket; until the welcome, host frames are dropped and a Stop waits, and the snapshot lands on the rows and the question the phone has", async () => {
  const room = await shedRoom();
  const { service, scheduler } = room;
  const rows = () =>
    service.emitted.flatMap((frame) =>
      frame.t === "msg" || frame.t === "tool" ? [transcriptRowKey(frame)] : [],
    );
  const joined = rows();
  expect(joined).toHaveLength(2);

  await room.host(RESYNC);
  const emitted = service.emitted.length;
  // A state sent meanwhile is dropped; another resync error answers a frame
  // sent before the hello and asks for nothing more.
  await room.host({ t: "state", state: { isStreaming: true, cwd: "/tmp" } });
  await room.host(RESYNC);
  service.downlink({ t: "interrupt", sessionId: META.id });
  await room.adapter.settled();
  expect(service.emitted).toHaveLength(emitted);
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "hello"]);

  await room.join();
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "hello", "abort"]);
  expect(new Set(rows())).toEqual(new Set(joined));
  // [the rejoin's settle]: the Stop's hold and the welcome's wait are over.
  expect(scheduler.timers).toHaveLength(1);
  scheduler.fireNext();
  expect(
    service.emitted.flatMap((frame) =>
      frame.t === "interaction" || frame.t === "interactionEnd"
        ? [`${frame.t} ${frame.id}`]
        : [],
    ),
  ).toEqual(["interaction ui-9", "interaction ui-9"]);
  expect(room.resyncs()).toEqual(["rejoin", "rejoined"]);
  room.adapter.stop();
});

test("an answer and a Stop the shed host may have dropped go again after the welcome, and omp's question asked again does not reach the phone again", async () => {
  const room = await shedRoom();
  const { service, scheduler } = room;
  service.downlink({
    t: "interactionReply",
    sessionId: META.id,
    id: "ui-9",
    response: { kind: "ask", answers: ["yes"] },
  });
  room.clock.now = 1_000;
  service.downlink({ t: "interrupt", sessionId: META.id });
  // Shed 8 s after the Stop: its hold has 2 s left.
  room.clock.now = 9_000;
  await room.host(RESYNC);
  // [the answer's hold, the Stop's hold, the welcome's wait]
  // and the word to the phone that the link is lost.
  expect(scheduler.timers.map((timer) => scheduler.delays.get(timer))).toEqual([
    60_000, 2_000, 30_000, 10_000,
  ]);

  await room.join();
  const answer = { t: "ui-response", reqId: 9, value: "yes" };
  expect(await room.sent()).toEqual([
    expect.objectContaining({ t: "hello" }),
    answer,
    { t: "abort" },
    expect.objectContaining({ t: "hello" }),
    answer,
    { t: "abort" },
  ]);
  expect(service.emitted.filter((frame) => frame.t === "interaction")).toEqual([
    expect.objectContaining({ id: "ui-9" }),
  ]);
  await room.host({ t: "ui-request-end", reqId: 9 });
  expect(service.emitted.at(-1)).toEqual({
    t: "interactionEnd",
    sessionId: META.id,
    id: "ui-9",
    reason: "resolved",
  });
  room.adapter.stop();
});

test("a Stop pressed longer ago than its hold is not sent again after a shed", async () => {
  const room = await shedRoom();
  room.service.downlink({ t: "interrupt", sessionId: META.id });
  room.clock.now = 10_000;
  await room.host(RESYNC);
  await room.join();
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "abort", "hello"]);
  room.adapter.stop();
});

test("an answer omp has not ended when the room closes goes again behind the next socket's hello", async () => {
  const room = await shedRoom();
  const { service, scheduler } = room;
  service.downlink({
    t: "interactionReply",
    sessionId: META.id,
    id: "ui-9",
    response: { kind: "ask", answers: ["yes"] },
  });
  room.sockets[0]?.close("room closed");
  await room.adapter.settled();
  // [the answer's hold, the reconnect, the relink word]
  scheduler.timers[1]?.();
  scheduler.timers.splice(1, 1);
  await until(() => room.sockets.length === 2);
  await room.open();
  await room.join();
  expect(await room.sent()).toEqual([
    expect.objectContaining({ t: "hello" }),
    { t: "ui-response", reqId: 9, value: "yes" },
  ]);
  expect(service.emitted.filter((frame) => frame.t === "interaction")).toEqual([
    expect.objectContaining({ id: "ui-9" }),
  ]);
  expect(scheduler.timers).toHaveLength(1);
  room.adapter.stop();
});

test("a rejoin's hello that gets no welcome is said again when the wait ends", async () => {
  const room = await shedRoom();
  const { scheduler } = room;
  await room.host(RESYNC);
  // [the welcome's wait, the relink word]
  expect(scheduler.timers.map((timer) => scheduler.delays.get(timer))).toEqual([
    30_000, 10_000,
  ]);
  scheduler.fireNext();
  await room.adapter.settled();
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "hello", "hello"]);
  await room.join();
  expect(room.resyncs()).toEqual(["rejoin", "rejoin", "rejoined"]);
  room.adapter.stop();
});

test("past omp's rejoin budget a shed guest leaves the room until the budget has room, a Stop meanwhile fails visibly, and the reconnect counts against the budget", async () => {
  const room = await shedRoom();
  const { scheduler, service } = room;
  for (const at of [1_000, 2_000, 3_000]) {
    room.clock.now = at;
    await room.host(RESYNC);
    await room.join();
  }
  room.clock.now = 4_000;
  await room.host(RESYNC);
  expect((await room.sent()).map(tagOf)).toEqual([
    "hello",
    "hello",
    "hello",
    "hello",
  ]);
  expect(room.sockets[0]?.closed()).toBe(true);
  expect(room.resyncs().slice(-2)).toEqual(["rejoined", "deferred"]);
  // [the rejoins' settle, the reconnect, the relink word]: the reconnect
  // waits until the first rejoin is 5 minutes old, and the phone is told.
  expect(scheduler.timers.map((timer) => scheduler.delays.get(timer))).toEqual([
    2_000,
    1_000 + 300_000 - 4_000,
    10_000,
  ]);
  scheduler.timers.pop()?.();
  expect(service.relinks).toEqual([true]);

  service.downlink({ t: "interrupt", sessionId: META.id });
  scheduler.timers.pop()?.();
  expect(service.emitted.at(-1)).toMatchObject({
    t: "controlError",
    action: "interrupt",
  });

  room.clock.now = 301_000;
  scheduler.timers.pop()?.();
  await until(() => room.sockets.length === 2);
  await room.open();
  await room.join();
  expect(service.relinks).toEqual([true, false]);
  // Booked as a rejoin: shed again at once, the guest waits again.
  room.clock.now = 301_500;
  await room.host(RESYNC);
  expect((await room.sent()).map(tagOf)).toEqual(["hello"]);
  expect(room.sockets[1]?.closed()).toBe(true);
  expect(room.resyncs().at(-1)).toBe("deferred");
  room.adapter.stop();
});

test("a user who switches branches again and again keeps the room: those rejoins do not spend the budget for a guest that is too slow", async () => {
  const room = await shedRoom();
  const prompt = (id: string, parentId: string) =>
    room.host({
      t: "entry",
      entry: sessionEntry(
        id,
        { role: "user", content: id, timestamp: 5_000 },
        parentId,
      ),
    });
  for (const n of [1, 2, 3, 4, 5]) {
    await prompt(`a${n}`, "e1");
    await prompt(`b${n}`, "e1");
    // Back onto the first: its rows came live and were dropped.
    await prompt(`c${n}`, `a${n}`);
    await room.join();
  }
  expect(room.resyncs()).toEqual(
    [1, 2, 3, 4, 5].flatMap(() => ["rejoin", "rejoined"]),
  );
  expect(room.sockets).toHaveLength(1);
  // The budget is whole for the guest the host sheds.
  await room.host(RESYNC);
  expect(room.resyncs().at(-1)).toBe("rejoin");
  room.adapter.stop();
});

/** Fire the pending timer set for `ms`, and take it off the list. */
function fire(scheduler: FakeScheduler, ms: number): void {
  const index = scheduler.timers.findIndex(
    (timer) => scheduler.delays.get(timer) === ms,
  );
  const [timer] = index < 0 ? [] : scheduler.timers.splice(index, 1);
  if (!timer) throw new Error(`no timer of ${ms} ms`);
  timer();
}

test("a room link lost for ten seconds shows as relinking until the next welcome; one never joined, or ended with a goodbye, does not", async () => {
  const room = await shedRoom();
  const { scheduler, service } = room;
  expect(room.adapter.joined).toBe(true);
  room.sockets[0]?.close("room closed");
  await room.adapter.settled();
  expect(room.adapter.joined).toBe(false);
  expect(service.relinks).toEqual([]);
  fire(scheduler, 10_000);
  expect(service.relinks).toEqual([true]);
  fire(scheduler, 500);
  await until(() => room.sockets.length === 2);
  await room.open();
  expect(service.relinks).toEqual([true]);
  await room.join();
  expect(service.relinks).toEqual([true, false]);

  // Back within the ten seconds: nothing is said.
  room.sockets[1]?.close("room closed");
  await room.adapter.settled();
  fire(scheduler, 500);
  await until(() => room.sockets.length === 3);
  await room.open();
  await room.join();
  expect(() => fire(scheduler, 10_000)).toThrow();
  expect(service.relinks).toEqual([true, false]);

  await room.host({ t: "bye", reason: "collab stopped" });
  expect(room.adapter.joined).toBe(false);
  room.sockets[2]?.close("room closed");
  await room.adapter.settled();
  expect(() => fire(scheduler, 10_000)).toThrow();
  room.adapter.stop();

  const fresh = await shedRoom(false);
  fresh.sockets[0]?.close("room closed");
  await fresh.adapter.settled();
  expect(() => fire(fresh.scheduler, 10_000)).toThrow();
  fresh.adapter.stop();
});

test("a first hello the room does not answer is said again, and what the phone sent meanwhile goes behind the welcome", async () => {
  const room = await shedRoom(false);
  room.service.downlink({ t: "interrupt", sessionId: META.id });
  fire(room.scheduler, 30_000);
  await room.adapter.settled();
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "hello"]);
  await room.join();
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "hello", "abort"]);
  expect(room.service.emitted.some((frame) => frame.t === "msg")).toBe(true);
  expect(room.diagnostics).toContainEqual({
    event: "collab_join_failed",
    sessionId: META.id,
    code: "no-welcome",
  });
  room.adapter.stop();
});

test("a hello refused while the session moves is said again, each wait twice the last, until the room takes it", async () => {
  const room = await shedRoom(false);
  const refusal = {
    t: "error",
    message: "Session transition in progress; join again when it completes",
  };
  for (const wait of [500, 1000, 2000]) {
    await room.host(refusal);
    expect(
      room.scheduler.timers.map((timer) => room.scheduler.delays.get(timer)),
    ).toEqual([wait]);
    fire(room.scheduler, wait);
    await room.adapter.settled();
  }
  expect(await room.sent()).toHaveLength(4);
  await room.join();
  expect(room.service.emitted.some((frame) => frame.t === "msg")).toBe(true);
  expect(
    room.diagnostics.filter((d) => d.event === "collab_join_failed"),
  ).toHaveLength(1);
  room.adapter.stop();
});

test("a room of another protocol version is told to the phone once and not asked again", async () => {
  for (const [version, says] of [
    [COLLAB_PROTO + 1, "Update omp-remote there."],
    [COLLAB_PROTO - 1, "Update omp,"],
  ] as const) {
    const room = await shedRoom(false);
    await room.host({
      t: "error",
      message: `protocol mismatch: host speaks v${version}, guest sent v${COLLAB_PROTO}`,
    });
    expect(room.service.emitted).toEqual([
      expect.objectContaining({
        t: "msg",
        role: "system",
        kind: "omp-error",
        text: expect.stringContaining(says),
      }),
    ]);
    expect(room.sockets[0]?.closed()).toBe(true);
    expect(room.scheduler.timers).toHaveLength(0);
    room.adapter.stop();
  }
});

test("a Stop omp refuses while it starts up fails visibly and is not sent again", async () => {
  const room = await shedRoom();
  room.service.downlink({ t: "interrupt", sessionId: META.id });
  await room.host({
    t: "error",
    message: "interrupting is unavailable until the host finishes starting up",
  });
  expect(room.service.emitted.at(-1)).toEqual({
    t: "controlError",
    sessionId: META.id,
    action: "interrupt",
    code: "control-failed",
    message:
      "The session cannot be stopped until the host finishes starting up. Press Stop again then.",
  });
  await room.host(RESYNC);
  await room.join();
  expect((await room.sent()).map(tagOf)).toEqual(["hello", "abort", "hello"]);
  room.adapter.stop();
});

test("what a room sends in an unknown shape is logged once by its field, never with the user's text", async () => {
  const room = await shedRoom();
  const before = room.diagnostics.length;
  const secret = "my private words";
  for (let i = 0; i < 2; i++) {
    await room.host({ t: "state", state: { isStreaming: secret } });
    await room.host({ t: "novel", text: secret });
    await room.host({
      t: "snapshot-chunk",
      final: true,
      entries: [
        ASSIGNMENT,
        { type: "message", id: "x", message: { role: 1, content: secret } },
      ],
    });
  }
  const skipped = { event: "collab_frame_skipped", sessionId: META.id };
  expect(room.diagnostics.slice(before)).toEqual([
    {
      ...skipped,
      part: "frame",
      type: "state",
      problem: "state.isStreaming invalid_type",
    },
    { ...skipped, part: "frame", type: "novel", problem: "t invalid_union" },
    {
      ...skipped,
      part: "entry",
      type: "message",
      problem: "message.role invalid_type",
    },
  ] as AgentDiagnostic[]);
  room.adapter.stop();
});

/** A phone's chat to `agentId`, sent as `clientId` (without one if none). */
function chatTo(agentId: string, clientId?: string): DownlinkFrame {
  return {
    t: "agentChat",
    sessionId: META.id,
    agentId,
    text: `Check the tests too, ${agentId}`,
    ...(clientId === undefined ? {} : { clientId }),
  };
}
/** omp's `agent-cmd` for {@link chatTo}'s chat to `agentId`. */
function agentCmd(agentId: string) {
  return {
    t: "agent-cmd",
    cmd: "chat",
    agentId,
    text: `Check the tests too, ${agentId}`,
  };
}
/** What the phone was told about its chats. */
function chatErrors(service: FakeService): UplinkFrame[] {
  return service.emitted.filter(
    (frame) => frame.t === "controlError" && frame.action === "agentChat",
  );
}
/** omp's error about an agent command it could not run for `agentId`. */
function agentError(agentId: string, reason: string) {
  return { t: "error", message: `agent ${agentId}: ${reason}` };
}
const IDLE_REASON =
  'Agent "0-Explore" is idle and cannot be revived (no reviver registered).';

test("a phone's chat to a subagent goes to the room as omp's agent-cmd chat", async () => {
  const room = await shedRoom();
  room.service.downlink(chatTo("0-Explore", "c1"));
  await room.adapter.settled();
  expect((await room.sent()).at(-1)).toEqual(agentCmd("0-Explore"));
  expect(chatErrors(room.service)).toEqual([]);
  room.adapter.stop();
});

test("a chat sent while the room is closed goes behind the next hello and omp's error about it is reported, one sent before is not sent again, and one that waits out its hold fails naming its clientId", async () => {
  const room = await shedRoom();
  const { service, scheduler } = room;
  const delays = () =>
    scheduler.timers.map((timer) => scheduler.delays.get(timer));
  service.downlink(chatTo("1-Scout", "c0"));
  await room.adapter.settled();
  room.sockets[0]?.close("room closed");
  await room.adapter.settled();
  service.downlink(chatTo("0-Explore", "c1"));
  // [the reconnect, the relink word, the chat's hold]
  expect(delays()).toEqual([500, 10_000, 60_000]);
  scheduler.fireNext();
  await until(() => room.sockets.length === 2);
  await room.open();
  await room.join();
  expect(await room.sent()).toEqual([
    expect.objectContaining({ t: "hello" }),
    agentCmd("0-Explore"),
  ]);
  expect(delays()).not.toContain(60_000);
  // omp answers a chat on the connection it came on, after its welcome: none
  // is read for the chat sent on the closed one.
  await room.host(agentError("1-Scout", "Error: aborted"));
  await room.host(agentError("0-Explore", `Error: ${IDLE_REASON}`));
  expect(chatErrors(service)).toEqual([
    {
      t: "controlError",
      sessionId: META.id,
      action: "agentChat",
      code: "control-failed",
      clientId: "c1",
      message: `The subagent did not take your message: ${IDLE_REASON}`,
    },
  ]);

  room.sockets[1]?.close("room closed");
  await room.adapter.settled();
  service.downlink(chatTo("0-Explore", "c2"));
  const hold = scheduler.timers.find(
    (timer) => scheduler.delays.get(timer) === 60_000,
  );
  if (!hold) throw new Error("the chat is not held");
  hold();
  expect(chatErrors(service).at(-1)).toEqual({
    t: "controlError",
    sessionId: META.id,
    action: "agentChat",
    code: "control-failed",
    clientId: "c2",
    message:
      "Your message didn't reach the subagent: the session was unreachable for a minute. Send it again once it is back.",
  });
  room.adapter.stop();
});

test("omp's error naming a subagent fails the latest chat sent to it, once, with omp's reason less its Error: prefix; a chat without a clientId is failed without one", async () => {
  const room = await shedRoom();
  const { service } = room;
  service.downlink(chatTo("0-Explore", "c1"));
  service.downlink(chatTo("0-Explore", "c2"));
  service.downlink(chatTo("1-Scout", "c3"));
  service.downlink(chatTo("2-Plan"));
  await room.adapter.settled();
  await room.host(agentError("0-Explore", `Error: ${IDLE_REASON}`));
  await room.host(agentError("0-Explore", `Error: ${IDLE_REASON}`));
  await room.host(agentError("2-Plan", "empty chat message"));
  expect(chatErrors(service)).toEqual([
    {
      t: "controlError",
      sessionId: META.id,
      action: "agentChat",
      code: "control-failed",
      clientId: "c2",
      message: `The subagent did not take your message: ${IDLE_REASON}`,
    },
    {
      t: "controlError",
      sessionId: META.id,
      action: "agentChat",
      code: "control-failed",
      message: "The subagent did not take your message: empty chat message",
    },
  ]);
  expect(chatErrors(service)[1]).not.toHaveProperty("clientId");
  room.adapter.stop();
});

test("omp refusing agent control fails the latest chat sent, an error about no chat sent is dropped, and the chats go with the session", async () => {
  const room = await shedRoom();
  const { service } = room;
  service.downlink(chatTo("0-Explore", "c1"));
  service.downlink(chatTo("1-Scout", "c2"));
  await room.adapter.settled();
  await room.host({
    t: "error",
    message:
      "Prompt was not submitted. Please resend it when the host is ready.",
  });
  await room.host(agentError("9-Gone", "Error: not found"));
  expect(chatErrors(service)).toEqual([]);

  await room.host({
    t: "error",
    message: "agent control is unavailable until the host finishes starting up",
  });
  // Reported once: omp naming its subagent now says nothing more.
  await room.host(agentError("1-Scout", "Error: aborted"));
  expect(chatErrors(service)).toEqual([
    {
      t: "controlError",
      sessionId: META.id,
      action: "agentChat",
      code: "control-failed",
      clientId: "c2",
      message:
        "The session did not take your message: agent control is unavailable until the host finishes starting up",
    },
  ]);

  await room.host({ t: "bye", reason: "session ended" });
  await room.host(agentError("0-Explore", "Error: aborted"));
  expect(chatErrors(service)).toHaveLength(1);
  room.adapter.stop();
});

test("chats that went out before the host shed the guest are not sent again after the welcome, and omp's errors about them reach the phone, during the wait and after", async () => {
  const room = await shedRoom();
  const { service } = room;
  service.downlink(chatTo("0-Explore", "c1"));
  service.downlink(chatTo("1-Scout", "c2"));
  await room.adapter.settled();
  await room.host(RESYNC);
  await room.host(agentError("0-Explore", "Error: aborted"));
  await room.join();
  await room.host(agentError("1-Scout", "Error: aborted"));
  expect((await room.sent()).map(tagOf)).toEqual([
    "hello",
    "agent-cmd",
    "agent-cmd",
    "hello",
  ]);
  expect(
    chatErrors(service).map((frame) =>
      frame.t === "controlError" ? frame.clientId : undefined,
    ),
  ).toEqual(["c1", "c2"]);
  room.adapter.stop();
});

function isTagged(value: unknown, tag: string): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "t" in value &&
    value.t === tag
  );
}
