import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newIdentity } from "@omp-remote/crypto";
import {
  AttentionMsg,
  NotifyEnvelope,
  type SessionMeta,
  openNotice,
} from "@omp-remote/protocol";
import { CollabHostFrameSchema } from "../src/collab/schema";
import { CollabTranslator } from "../src/collab/translate";
import { uplinkDevice } from "../src/devices";
import { NotifyState } from "../src/notify-state";
import { AgentService } from "../src/service";
import { Uplink, type UplinkSocket, WS_OPEN } from "../src/uplink";

// What a host-agent restart does to the waits of its Collab sessions, through
// the service, the uplink's notifier and the state file, as main.ts wires
// them: a room states an idle session's wait again when it is joined.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  setSystemTime();
});

const meta: SessionMeta = {
  id: "s1",
  cwd: "/x/p",
  project: "p",
  model: "m",
  title: "Fix login",
  pid: 3,
  startedAt: 0,
};
/** When the first run starts; the second starts an hour later. */
const FIRST = 1_800_000_000_000;
const SECOND = FIRST + 3_600_000;
/** When the session's turn in the first run gave its reply. */
const REPLIED = FIRST + 1_000;

/** An aggregator link that opens at once and keeps the pushes it is sent. */
class PushSocket implements UplinkSocket {
  readonly readyState = WS_OPEN;
  readonly bufferedAmount = 0;
  readonly opened = Promise.withResolvers<void>();
  readonly notices: string[] = [];
  #sent = Promise.withResolvers<void>();
  send(data: string | Uint8Array): void {
    const line =
      typeof data === "string" ? data : new TextDecoder().decode(data);
    const msg = AttentionMsg.safeParse(JSON.parse(line));
    if (!msg.success || msg.data.notice === undefined) return;
    this.notices.push(msg.data.notice);
    this.#sent.resolve();
    this.#sent = Promise.withResolvers<void>();
  }
  /** The next push after those sent so far. */
  next(): Promise<void> {
    return this.#sent.promise;
  }
  close(): void {}
  onOpen(cb: () => void): void {
    queueMicrotask(() => {
      cb();
      this.opened.resolve();
    });
  }
  onClose(): void {}
  onMessage(): void {}
  onError(): void {}
}

/** A machine with one paired phone, whose state file outlives each run. */
async function machine() {
  const dir = await mkdtemp(join(tmpdir(), "omp-remote-restart-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const phone = await newIdentity();
  const device = await uplinkDevice(await newIdentity(), {
    id: phone.publicKey,
    publicKey: phone.publicKey,
  });

  /** A host-agent run from `startedAt` on, which joins the session's room. */
  return async (startedAt: number) => {
    setSystemTime(startedAt);
    const state = new NotifyState({ path: join(dir, "notify-state.json") });
    await state.load();
    const svc = new AgentService({
      token: "tok",
      ipcPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\omp-remote-restart-${crypto.randomUUID()}`
          : join(dir, `${startedAt}.sock`),
      hostIdleMs: () => null,
      leftWaiting: (sessionId, at) => state.leftWaiting(sessionId, at),
    });
    await svc.start();
    const socket = new PushSocket();
    const uplink = new Uplink({
      url: "ws://aggregator.test/agent",
      machineId: "m1",
      token: "tok",
      devices: [device],
      feed: svc,
      notifyState: state,
      // Presence unknown: a push goes out at once.
      hostIdleMs: () => null,
      socketFactory: () => socket,
    });
    let running = true;
    const stop = async (): Promise<void> => {
      if (!running) return;
      running = false;
      uplink.stop();
      await svc.stop();
      await state.settled();
    };
    cleanups.push(stop);
    uplink.start();
    await socket.opened.promise;
    const registration = svc.registerCollabSession(meta, () => {});
    // Another in each run: the next one still knows its wait.
    const otherId = `other-${startedAt}`;
    const other = svc.registerCollabSession({ ...meta, id: otherId }, () => {});
    let asked = 0;
    const translator = new CollabTranslator(meta.id, () => {});
    return {
      svc,
      stop,
      /** What the session's room sends. */
      room(...raw: unknown[]): void {
        for (const frame of raw.map((r) => CollabHostFrameSchema.parse(r))) {
          const out = translator.host(frame);
          if (frame.t === "snapshot-chunk") registration.snapshot(out);
          else for (const f of out) registration.emit(f);
        }
      },
      /** The waits a phone that connects now is shown for the session. */
      waits: () =>
        svc
          .replay()
          .flatMap((m) =>
            m.t === "attention" && m.sessionId === meta.id ? [m.at] : [],
          ),
      /** Every push for the session so far: its reply or question, or
       *  `clear`. Pushes go out in order, so once one for another session is
       *  out, none is left. */
      async pushed(): Promise<string[]> {
        asked++;
        other.emit({
          t: "state",
          sessionId: otherId,
          model: "m",
          streaming: true,
          title: "",
        });
        other.emit({
          t: "attention",
          sessionId: otherId,
          reason: "idle",
        });
        for (;;) {
          const sent = socket.next();
          const notices = await Promise.all(
            socket.notices.map((notice) =>
              openNotice(
                device.notifyKey,
                NotifyEnvelope.parse(JSON.parse(notice)),
              ),
            ),
          );
          const marks = notices.filter(
            (n) => n.sessionId === otherId && n.kind === "attention",
          );
          if (marks.length === asked)
            return notices
              .filter((n) => n.sessionId === meta.id)
              .map((n) => (n.kind === "clear" ? "clear" : n.detail));
          await sent;
        }
      },
    };
  };
}

const answer = (timestamp: number) => ({
  role: "assistant",
  content: [{ type: "text", text: "Done." }],
  stopReason: "stop",
  timestamp,
});
/** The room as a guest that joins finds it: at rest on a reply, or at work. */
const joined = (isStreaming: boolean, repliedAt?: number) => [
  {
    t: "welcome",
    proto: 3,
    header: { title: "Fix login" },
    state: { isStreaming, cwd: "/x/p" },
    entryCount: repliedAt === undefined ? 0 : 2,
  },
  {
    t: "snapshot-chunk",
    final: true,
    entries:
      repliedAt === undefined
        ? []
        : [
            {
              type: "message",
              id: "u1",
              message: {
                role: "user",
                content: "go",
                timestamp: repliedAt - 500,
              },
            },
            { type: "message", id: "a1", message: answer(repliedAt) },
          ],
  },
];
/** A run that ends on a reply while the guest is there. */
const liveTurn = (repliedAt: number) => [
  { t: "event", event: { type: "agent_start" } },
  { t: "event", event: { type: "message_end", message: answer(repliedAt) } },
  { t: "event", event: { type: "agent_end", isTerminal: true } },
];

test("a wait the user read before a host-agent restart neither shows as waiting nor is pushed after it", async () => {
  const run = await machine();
  const first = await run(FIRST);
  first.room(...joined(true), ...liveTurn(REPLIED));
  expect(first.waits()).toEqual([REPLIED]);
  expect(await first.pushed()).toEqual(["Done."]);
  // Read: the same mark the desk rule sets.
  first.svc.deliverDownlink({ t: "noticeSeen", sessionId: "s1", at: REPLIED });
  expect(await first.pushed()).toEqual(["Done.", "clear"]);
  await first.stop();

  const second = await run(SECOND);
  second.room(...joined(false, REPLIED));
  expect(second.waits()).toEqual([]);
  expect(await second.pushed()).toEqual([]);

  // Its next turn waits like any other, also when the room is joined again.
  second.room(...liveTurn(SECOND + 1_000));
  second.room(...joined(false, SECOND + 1_000));
  expect(second.waits()).toEqual([SECOND + 1_000]);
});

test("a wait nobody read before a restart still shows after it, and is not pushed again", async () => {
  const run = await machine();
  const first = await run(FIRST);
  first.room(...joined(true), ...liveTurn(REPLIED));
  expect(await first.pushed()).toEqual(["Done."]);
  await first.stop();

  const second = await run(SECOND);
  second.room(...joined(false, REPLIED));
  expect(second.waits()).toEqual([REPLIED]);
  expect(await second.pushed()).toEqual([]);
});

test("a run that ended while no host-agent ran shows as waiting and is pushed once, also when the room is joined again", async () => {
  const run = await machine();
  const first = await run(FIRST);
  first.room(...joined(true));
  expect(await first.pushed()).toEqual([]);
  await first.stop();

  const ended = SECOND - 5_000;
  const second = await run(SECOND);
  second.room(...joined(false, ended));
  second.room(...joined(false, ended));
  expect(second.waits()).toEqual([ended]);
  expect(await second.pushed()).toEqual(["Done."]);
});

test("an idle session no earlier run left a record of does not show as waiting, nor is it pushed", async () => {
  const run = await machine();
  const only = await run(SECOND);
  only.room(...joined(false, REPLIED));
  expect(only.waits()).toEqual([]);
  expect(await only.pushed()).toEqual([]);
});

test("a reply that began before a restart and ended after it keeps waiting when the room is joined again", async () => {
  const run = await machine();
  const only = await run(SECOND);
  only.room(...joined(true), ...liveTurn(SECOND - 1_000));
  only.room(...joined(false, SECOND - 1_000));
  expect(only.waits()).toEqual([SECOND - 1_000]);
});
