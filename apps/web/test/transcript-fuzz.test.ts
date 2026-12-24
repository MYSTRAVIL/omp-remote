import { expect, test } from "bun:test";
import {
  type SealedFrame,
  type SessionMeta,
  type TranscriptPageFrame,
  transcriptRowKey,
} from "@omp-remote/protocol";
import { AppStore } from "../src/core/store";
import { hostRowKey, olderRows } from "../src/core/transcript";

// The store against a model of one session's host: omp's room file with its
// branches, the host-agent's retained rows, sent as windows, and a link that
// comes and goes. Once the host has nothing more on its way, what the phone
// holds must be the newest rows of the conversation, in the host's order and
// without a hole, and the rest one tap away. The rows' times are as omp has
// them: they say nothing about the order.

const S = "s1";
const SEEDS = 100;
const STEPS = 45;
/** Rows per window and per page (`PAGE_ROWS` of the host-agent). */
const PAGE = 100;

type RowFrame = TranscriptPageFrame["frames"][number] &
  ({ t: "msg" } | { t: "tool" });
interface Row {
  key: string;
  /** As the room's file has it; a row still open is as far as omp got. */
  frame: RowFrame;
  image: boolean;
}

const META: SessionMeta = {
  id: S,
  cwd: "/work/p",
  project: "p",
  model: "m",
  title: "T",
  pid: 10,
  startedAt: 0,
};

/** mulberry32. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

class Host {
  readonly store = new AppStore();
  readonly log: string[] = [];
  readonly #random: () => number;
  /** Every row of every branch, in the order omp wrote them. */
  readonly #file: Row[] = [];
  /** The active branch, and others it was on. */
  #branch: Row[] = [];
  #left: Row[][] = [];
  /** Calls that run and replies that stream, each with how it ends. */
  #open: { row: Row; end: RowFrame; seq: number }[] = [];
  #now = 1_000_000;
  #seq = 0;
  #clearedAt = 0;
  /** The host-agent: what it retains, forgot by rewinds, and the clear it knows. */
  #kept = new Map<string, RowFrame>();
  #rewound = new Set<string>();
  #agentCleared = 0;
  /** The agent is in the room; it has read it; it knows omp's queue. */
  #room = true;
  #read = true;
  #bridge = true;
  #linked = false;
  #syncs = 0;
  /** Prompts sent and not taken in, and those omp has. */
  readonly #waiting: { clientId: string; text: string }[] = [];
  readonly #taken = new Set<string>();
  #errors = 0;

  constructor(seed: number) {
    this.#random = random(seed);
    this.store.setMachineList(["m1"]);
  }

  #below(n: number): number {
    return Math.floor(this.#random() * n);
  }

  #chance(p: number): boolean {
    return this.#random() < p;
  }

  #toPhone(...frames: SealedFrame[]): void {
    if (!this.#linked) return;
    for (const frame of frames) this.store.applyFrame("m1", frame);
  }

  /** A time omp may give a row: a prompt's is when it was queued, a reply's
   *  when it began, a call's in the file when its result came. */
  #time(): number {
    return Math.max(
      this.#clearedAt + 1,
      this.#now + this.#below(120_000) - this.#below(400_000),
    );
  }

  /** The agent takes a room frame in and relays it. */
  #relay(row: Row, frame: RowFrame = row.frame): void {
    if (!this.#room) return;
    this.#rewound.delete(row.key);
    this.#kept.set(row.key, frame);
    this.#toPhone(frame);
  }

  #relayRewound(dropped: string[]): void {
    for (const key of dropped) {
      this.#kept.delete(key);
      this.#rewound.add(key);
    }
    this.#toPhone({ t: "transcriptRewound", sessionId: S, dropped });
  }

  #relayClear(): void {
    if (this.#clearedAt <= this.#agentCleared) return;
    this.#agentCleared = this.#clearedAt;
    for (const [key, frame] of this.#kept)
      if ((frame.at ?? 0) <= this.#clearedAt) this.#kept.delete(key);
    this.#toPhone({
      t: "transcriptCleared",
      sessionId: S,
      at: this.#clearedAt,
    });
  }

  /** The host announces the image of `row`: its bytes only on a fetch. */
  #image(
    row: Row,
    deferred: boolean,
  ): Extract<SealedFrame, { t: "mediaInit" }> {
    return {
      t: "mediaInit",
      sessionId: S,
      mediaId: `i:${row.key}`,
      anchor:
        row.frame.t === "tool"
          ? { kind: "tool", callId: row.frame.callId }
          : { kind: "message", msgId: row.frame.msgId },
      mimeType: "image/png",
      size: 1,
      totalChunks: 1,
      ...(deferred ? { deferred: true as const } : {}),
    };
  }

  #add(frame: RowFrame, end?: RowFrame): Row {
    const row: Row = {
      key: transcriptRowKey(frame),
      frame,
      image: this.#chance(0.05),
    };
    this.#file.push(row);
    this.#branch.push(row);
    if (end) this.#open.push({ row, end, seq: this.#seq });
    this.#relay(row);
    if (row.image && this.#room) this.#toPhone(this.#image(row, true));
    return row;
  }

  /** One of the open rows ends, in whatever order they do. */
  #finish(): void {
    const [open] = this.#open.splice(this.#below(this.#open.length), 1);
    if (open === undefined) return;
    open.row.frame = open.end;
    this.#relay(open.row);
  }

  #finishAll(): void {
    while (this.#open.length > 0) this.#finish();
  }

  #user(): RowFrame {
    this.#seq += 1;
    const sent = this.#waiting.shift();
    if (sent !== undefined) this.#taken.add(sent.clientId);
    return {
      t: "msg",
      sessionId: S,
      phase: "end",
      msgId: `r${this.#seq}`,
      role: "user",
      text: sent?.text ?? `from the desk r${this.#seq}`,
      at: this.#time(),
      ...(sent === undefined ? {} : { clientId: sent.clientId }),
    };
  }

  /** omp writes a row, or a batch of calls that run side by side; the agent
   *  hears of it while it is in the room. */
  #write(): void {
    this.#now += 1 + this.#below(3_000);
    if (this.#open.length > 0 && this.#chance(0.7)) this.#finish();
    // omp waits for its calls: none runs on while a page of rows follows it.
    while (this.#open.some((o) => this.#seq - o.seq > PAGE / 4)) this.#finish();
    const kind = this.#random();
    if (kind < 0.35)
      for (let n = 1 + this.#below(4); n > 0; n -= 1) {
        this.#seq += 1;
        const call = {
          t: "tool" as const,
          sessionId: S,
          callId: `r${this.#seq}`,
          name: "bash",
        };
        this.#add(
          {
            ...call,
            phase: "start",
            status: "running",
            preview: "",
            at: this.#time(),
          },
          {
            ...call,
            phase: "end",
            status: "done",
            preview: call.callId,
            at: this.#time(),
          },
        );
      }
    else if (kind < 0.5) this.#add(this.#user());
    else {
      this.#seq += 1;
      const id = `r${this.#seq}`;
      const reply = {
        t: "msg" as const,
        sessionId: S,
        msgId: id,
        role: kind < 0.6 ? "thinking" : "assistant",
        at: this.#time(),
      };
      const end = { ...reply, phase: "end" as const, text: `reply ${id}` };
      const start = { ...reply, phase: "start" as const, text: "re" };
      if (this.#chance(0.1)) {
        // A steer lands while it streams: what it says from then on is below.
        this.#relay({ key: `m:${id}`, frame: start, image: false });
        this.#add(this.#user());
        this.#kept.delete(`m:${id}`);
        this.#add({ ...start, phase: "update", text: "reply" }, end);
      } else this.#add(start, end);
    }
  }

  /** The active branch moves: to an earlier row, or to a branch it left. */
  #move(): void {
    this.#finishAll();
    const from = this.#branch;
    const back = this.#chance(0.4)
      ? this.#left[this.#below(this.#left.length)]
      : undefined;
    const to = back ?? from.slice(0, 1 + this.#below(from.length));
    if (to === from) return;
    // A window without rows changes none: the model never empties a session
    // but by a clear, which the phone hears of.
    if (!to.some((row) => (row.frame.at ?? 0) > this.#clearedAt)) return;
    this.#left = [...this.#left.filter((branch) => branch !== to), from];
    this.#branch = [...to];
    if (!this.#room) return;
    const kept = new Set(to);
    this.#relayRewound(from.filter((r) => !kept.has(r)).map((r) => r.key));
    const had = new Set(from);
    for (const row of to)
      if (!had.has(row) && (row.frame.at ?? 0) > this.#agentCleared) {
        // Its entries come again: a call's, then its result's.
        if (row.frame.t === "tool")
          this.#relay(row, { ...row.frame, phase: "start", status: "running" });
        this.#relay(row);
      }
  }

  /** The session's newest rows as the agent keeps them, bracketed. */
  #window(): SealedFrame[] {
    const rows = [...this.#kept];
    let start = Math.max(0, rows.length - PAGE);
    const echo = rows.findIndex(([, f]) => f.t === "msg" && f.clientId);
    if (echo >= 0) start = Math.min(start, echo);
    const sent = rows.slice(start);
    return [
      { t: "transcriptWindow", sessionId: S, phase: "start" },
      ...(start > 0
        ? [
            {
              t: "transcriptTrimmed" as const,
              sessionId: S,
              older: start,
              oldest: rows[0]?.[0] ?? "",
            },
          ]
        : []),
      ...sent.map(([, frame]) => frame),
      ...this.#images(sent.map(([key]) => key)).map((row) =>
        this.#image(row, true),
      ),
      {
        t: "transcriptWindow",
        sessionId: S,
        phase: "end",
        ...(this.#bridge ? { settles: true as const } : {}),
      },
    ];
  }

  /** The agent joins the room and reads it: one window of the active branch,
   *  in which the link may go, or come back while it still reads. */
  #snapshot(cut: boolean): void {
    // What is live comes after the snapshot.
    this.#room = false;
    if (cut && this.#chance(0.5)) this.#reconnect(this.#chance(0.2));
    this.#room = true;
    this.#kept = new Map(
      this.#branch
        .filter((row) => (row.frame.at ?? 0) > this.#agentCleared)
        .map((row) => [row.key, row.frame]),
    );
    for (const key of this.#kept.keys()) this.#rewound.delete(key);
    this.#read = true;
    const frames = this.#window();
    if (!cut || this.#chance(0.5)) this.#toPhone(...frames);
    else {
      this.#toPhone(...frames.slice(0, this.#below(frames.length)));
      this.#linked = false;
    }
    if (this.#chance(0.5)) this.#knowQueue();
  }

  /** The session's bridge is back at a restarted agent: it says the last
   *  clear and what omp has queued, and the window comes again. */
  #knowQueue(): void {
    this.#relayClear();
    if (this.#bridge) return;
    this.#bridge = true;
    const frames = this.#read ? this.#window() : [];
    const queued: SealedFrame = {
      t: "promptsQueued",
      sessionId: S,
      clientIds: this.#waiting.map((prompt) => prompt.clientId),
    };
    if (this.#chance(0.5)) this.#toPhone(queued, ...frames);
    else this.#toPhone(...frames, queued);
  }

  /** The phone's link is new: maybe live rows, then the replay, `cut` when
   *  the link goes again in the middle of it. */
  #reconnect(cut = false): void {
    this.store.awaitSnapshots();
    this.#linked = true;
    this.store.restartTransfers();
    this.#syncs += 1;
    const id = `sync-${this.#syncs}`;
    this.store.noteSync("m1", id);
    if (this.#read) while (this.#chance(0.3)) this.#write();
    const frames: SealedFrame[] = [
      { t: "replayStart", features: ["windows"] },
      { t: "sessions", sessions: [META] },
    ];
    if (this.#agentCleared > 0)
      frames.push({
        t: "transcriptCleared",
        sessionId: S,
        at: this.#agentCleared,
      });
    if (this.#rewound.size > 0)
      frames.push({
        t: "transcriptRewound",
        sessionId: S,
        dropped: [...this.#rewound],
      });
    if (this.#read) frames.push(...this.#window());
    frames.push({
      t: "replayEnd",
      syncId: id,
      ...(this.#bridge
        ? { queued: this.#waiting.map((prompt) => prompt.clientId) }
        : {}),
    });
    const end = cut ? this.#below(frames.length) : frames.length;
    this.#toPhone(...frames.slice(0, end));
    if (cut) this.#linked = false;
  }

  #images(keys: readonly string[]): Row[] {
    const wanted = new Set(keys);
    return this.#file.filter((row) => row.image && wanted.has(row.key));
  }

  /** One tap on "Load earlier"; false when it is not offered. */
  #page(): boolean {
    const before = this.store.claimTranscriptFetch(S);
    if (before === undefined) return false;
    const keys = [...this.#kept.keys()];
    const end = keys.indexOf(before);
    const start = Math.max(0, end - PAGE);
    const taken = keys.slice(start, Math.max(0, end));
    this.#toPhone({
      t: "transcriptPage",
      sessionId: S,
      before,
      frames: [
        ...taken.flatMap((key) => this.#kept.get(key) ?? []),
        ...this.#images(taken).map((row) => this.#image(row, true)),
      ],
      older: start,
    });
    return true;
  }

  #prompt(): void {
    const n = this.#waiting.length + this.#taken.size + 1;
    const prompt = { clientId: `c${n}`, text: `prompt ${n}` };
    this.store.addPendingPrompt(S, prompt.text, "followUp", prompt.clientId);
    this.#waiting.push(prompt);
  }

  step(): void {
    const dice = this.#random();
    const run = (name: string, act: () => void): void => {
      this.log.push(name);
      act();
    };
    if (dice < 0.4)
      run("write", () => {
        for (let n = 1 + this.#below(this.#chance(0.3) ? 150 : 8); n > 0; n--)
          this.#write();
      });
    else if (dice < 0.5)
      run("unlink", () => {
        this.#linked = false;
      });
    else if (dice < 0.62) run("link", () => this.#reconnect());
    else if (dice < 0.66) run("link cut", () => this.#reconnect(true));
    else if (dice < 0.7)
      run("room lost", () => {
        this.#room = false;
      });
    else if (dice < 0.77) run("snapshot", () => this.#snapshot(false));
    else if (dice < 0.81) run("snapshot cut", () => this.#snapshot(true));
    else if (dice < 0.84)
      run("agent restart", () => {
        this.#kept = new Map();
        this.#rewound = new Set();
        this.#agentCleared = 0;
        this.#room = false;
        this.#read = false;
        this.#bridge = false;
        if (this.#linked) this.#reconnect();
      });
    else if (dice < 0.88 && this.#branch.length > 0)
      run("move", () => this.#move());
    else if (dice < 0.89)
      run("clear", () => {
        this.#finishAll();
        // Every row so far is from before it.
        this.#now += 200_000;
        this.#clearedAt = this.#now;
        if (this.#bridge) this.#relayClear();
      });
    else if (dice < 0.94) run("page", () => this.#page());
    else if (dice < 0.98) run("prompt", () => this.#prompt());
    else if (this.#linked)
      run("refused", () => {
        this.#errors += 1;
        this.#toPhone({
          t: "controlError",
          sessionId: S,
          action: "compact",
          code: "control-failed",
          message: `refused ${this.#errors}`,
        });
      });
  }

  /** Nothing is on its way: the link and the room are up, both read whole. */
  settle(): void {
    if (!this.#room) this.#snapshot(false);
    this.#knowQueue();
    if (!this.#linked) this.#reconnect();
  }

  #held(): string[] {
    return (this.store.transcriptFor(S)?.entries ?? []).flatMap(
      (e) => hostRowKey(e) ?? [],
    );
  }

  /** What is wrong with what the phone shows; undefined for nothing. */
  wrong(): string | undefined {
    const state = this.store.transcriptFor(S);
    const all = [...this.#kept.keys()];
    const want = this.#branch
      .filter((row) => (row.frame.at ?? 0) > this.#clearedAt)
      .map((row) => row.key);
    if (all.join() !== want.join()) return "the model's agent is off";
    const held = this.#held();
    const newest = held.length === 0 ? "" : all.slice(-held.length).join();
    if (held.join() !== newest) return this.#differs(held, all);
    // A move that takes every row held leaves nothing to page before: the
    // host has no fetch for that, its next window brings the rest.
    if (held.length > 0 && held.length < all.length)
      if (state === undefined || olderRows(state) === undefined)
        return "older rows, and no way to load them";
    for (const e of state?.entries ?? []) {
      const frame = this.#kept.get(hostRowKey(e) ?? "");
      if (e.kind === "tool" && frame?.t === "tool") {
        if (e.done !== (frame.phase === "end") || e.preview !== frame.preview)
          return `${e.callId} is ${e.status}, not ${frame.status}`;
      } else if (e.kind === "message" && frame?.t === "msg")
        if (e.text !== frame.text || e.streaming !== (frame.phase !== "end"))
          return `${e.msgId} says ${e.text}, not ${frame.text}`;
    }
    const own = (state?.entries ?? []).filter((e) => !hostRowKey(e));
    const prompts = own.flatMap((e) =>
      e.kind === "message" && e.clientId ? [e] : [],
    );
    for (const { clientId } of this.#waiting) {
      const echo = prompts.find((e) => e.clientId === clientId);
      if (echo === undefined) return `${clientId} is gone`;
      if (echo.pending === undefined) return `${clientId} reads not delivered`;
    }
    if (own.length - prompts.length !== this.#errors) return "an error is gone";
    return undefined;
  }

  #differs(held: string[], all: string[]): string {
    const base = all.length - held.length;
    const at = held.findIndex((key, i) => key !== all[base + i]);
    const kept = new Set(all);
    const missing = all.slice(all.indexOf(held[0] ?? ""));
    return [
      `row ${at} of ${held.length} held: ${held.slice(Math.max(0, at - 2), at + 4)}`,
      `host has ${all.length}: ${all.slice(Math.max(0, base + at - 2), base + at + 4)}`,
      `not the host's: ${held.filter((key) => !kept.has(key)).slice(0, 5)}`,
      `missing: ${missing.filter((key) => !held.includes(key)).slice(0, 5)}`,
    ].join("; ");
  }

  /** Every older row pages in, and every image drawn then loads. */
  exhausted(): string | undefined {
    this.store.restartTransfers();
    while (this.#page());
    const wrong = this.wrong();
    if (wrong !== undefined) return wrong;
    if (this.#held().length > 0 && this.#held().length !== this.#kept.size)
      return "paging ended early";
    for (const e of this.store.transcriptFor(S)?.entries ?? [])
      for (const { mediaId } of e.media ?? []) {
        const row = this.#file.find((r) => `i:${r.key}` === mediaId);
        if (!row || !this.store.claimMediaFetch(S, mediaId))
          return `${mediaId} cannot be asked for`;
        this.#toPhone(this.#image(row, false), {
          t: "mediaChunk",
          sessionId: S,
          mediaId,
          index: 0,
          data: "AA==",
        });
        const now = e.media?.find((m) => m.mediaId === mediaId);
        if (now?.status !== "ready") return `${mediaId} is ${now?.status}`;
      }
    return undefined;
  }
}

test("whatever cuts the link or the room, the phone holds the newest rows without a hole and can load the rest", () => {
  const failures: string[] = [];
  for (let seed = 1; seed <= SEEDS; seed += 1) {
    const host = new Host(seed);
    let wrong: string | undefined;
    for (let n = 0; n < STEPS && wrong === undefined; n += 1) {
      host.step();
      if (n % 5 !== 4) continue;
      host.log.push("settle");
      host.settle();
      wrong = host.wrong();
    }
    wrong ??= host.exhausted();
    if (wrong !== undefined)
      failures.push(`seed ${seed}: ${wrong}\n  ${host.log.join(", ")}`);
  }
  expect(failures.slice(0, 3)).toEqual([]);
}, 30_000);
