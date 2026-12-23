// The sessions of phone-flow.gif, played by a scripted bridge. The server, the
// agent, the app and the push are the real ones. Everything the sessions say
// is invented, after apps/web/dev/readme-shots.ts.
//
// Record it again (Android emulator with Chrome and Google Play services):
//  1. Set OMP_REMOTE_STATE_DIR, OMP_REMOTE_IPC_PATH and the home folder
//     (HOME, USERPROFILE) to throwaway places, so nothing real can show. Then
//     `omp-remote init --name workstation --role host --port 18788`, set
//     `listen.host` to 127.0.0.1 and `agent.ompBin` to a name that does not
//     exist, and write {"awaySec":0} to notify-policy.json in the state dir.
//  2. `omp-remote run`. In a second shell with the same variables:
//     `bun docs/media/phone-flow.ts`.
//  3. As root on the emulator (`adb -s <serial> root`), so it may use port 80:
//     `adb -s <serial> reverse tcp:80 tcp:18788`. Open
//     http://omp-remote.localhost in its Chrome with the `#pair=` part of the
//     printed link, sign in, pair and allow notifications. The name matters:
//     on plain `localhost` the app runs without its service worker. Then
//     "Install app" in Chrome's menu, start it from its icon and close the tab.
//  4. `adb -s <serial> shell settings put system show_touches 1`, lock the
//     screen and wake it, and start `adb -s <serial> shell screenrecord`. GET
//     http://127.0.0.1:18789/ask, tap the notification, then "Approve Once".
//     Tap with `adb -s <serial> emu event mouse <x> <y> 0 1` (then `0 0`):
//     Android draws no marker for `input tap`. Start this script again before
//     another take.
//  5. Cut it to START..END seconds and convert it. The last 0.4 s fade into
//     the first frames, so it loops:
//     ffmpeg -i take.mp4 -filter_complex "[0:v]fps=12.5,tpad=stop_mode=clone:
//       stop_duration=5,trim=START:END,setpts=PTS-STARTPTS,scale=540:-2:
//       flags=lanczos,setsar=1,split[a][b];[b]trim=0:0.48,setpts=PTS-STARTPTS
//       [s];[a][s]xfade=duration=0.4:offset=<END-START-0.4>,split[c][d];
//       [c]palettegen=max_colors=160[p];[d][p]paletteuse=dither=bayer:
//       bayer_scale=4:diff_mode=rectangle" phone-flow.gif
import type { SessionMeta, UplinkFrame } from "../../packages/protocol/src";
import { connectIpc, ipcPath, stateDir } from "../../packages/protocol/src/ipc";

const CONTROL_PORT = 18789;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const started = Date.now();

const token = (await Bun.file(`${stateDir()}/ipc-token`).text()).trim();

const MODELS = {
  "claude-opus-4-5": {
    id: "anthropic/claude-opus-4-5",
    name: "Claude Opus 4.5",
  },
  "claude-sonnet-4-5": {
    id: "anthropic/claude-sonnet-4-5",
    name: "Claude Sonnet 4.5",
  },
  "gpt-5": { id: "openai/gpt-5", name: "GPT-5" },
};
type Model = keyof typeof MODELS;

/** One session on its own connection, as each omp process has. */
async function open(
  key: string,
  title: string,
  model: Model,
  startedAgo: number,
) {
  const conn = await connectIpc(ipcPath(), token);
  // A new id per run: the agent keeps the transcript of an id it has seen.
  const sessionId = `${key}-${started.toString(36)}`;
  const { id: modelId, name: modelName } = MODELS[model];
  const session: SessionMeta = {
    id: sessionId,
    cwd: "/home/dev/code/acme-api",
    project: "acme-api",
    model,
    modelId,
    modelName,
    title,
    pid: 4000 + Math.round(startedAgo / MINUTE),
    startedAt: started - startedAgo,
  };
  conn.send({
    t: "hello",
    session,
    capabilities: [
      "closeSession",
      "setMode",
      "renameSession",
      "files",
      "commands",
    ],
  });
  conn.send({
    t: "modelCatalog",
    sessionId,
    configured: true,
    currentId: modelId,
    currentEffort: "high",
    models: Object.values(MODELS).map(({ id, name }) => ({
      id,
      name,
      provider: id.split("/", 1)[0] ?? "",
      efforts: ["low", "medium", "high"],
      acceptsImages: true,
    })),
    roles: [],
  });
  return {
    conn,
    sessionId,
    send: (frame: UplinkFrame) => conn.send(frame),
    state: (streaming: boolean, contextPct: number) =>
      conn.send({
        t: "state",
        sessionId,
        model,
        modelId,
        modelName,
        thinkingLevel: "high",
        contextPct,
        contextTokens: contextPct * 2000,
        contextWindow: 200_000,
        streaming,
        title,
      }),
  };
}

// ── The rest of the list ────────────────────────────────────────────────────

const flaky = await open(
  "flaky-retry",
  "Fix flaky retry test",
  "claude-opus-4-5",
  124 * MINUTE,
);
flaky.state(true, 12);
flaky.send({
  t: "tool",
  sessionId: flaky.sessionId,
  phase: "start",
  callId: "retry",
  name: "bash",
  status: "running",
  title: "Running the retry test 50 times",
  preview: "bun test retry --rerun-each 50",
});

const rateLimit = await open(
  "rate-limit",
  "Rate limit login attempts",
  "gpt-5",
  38 * MINUTE,
);
rateLimit.state(false, 14);

// ── The session of the flow ─────────────────────────────────────────────────

const ci = await open(
  "ci-runners",
  "New CI runners",
  "claude-sonnet-4-5",
  6 * MINUTE,
);
const { sessionId } = ci;
ci.state(true, 9);
ci.send({
  t: "msg",
  sessionId,
  phase: "end",
  msgId: "prompt",
  role: "user",
  text: "Move CI to the new runners and check that it passes.",
  at: started - 5 * MINUTE,
});
ci.send({
  t: "tool",
  sessionId,
  phase: "end",
  callId: "edit",
  name: "edit",
  status: "done",
  title: "Switching the runners",
  preview: ".github/workflows/ci.yml",
  diff: [
    {
      path: ".github/workflows/ci.yml",
      lines: [
        { kind: "ctx", line: 8, text: "  test:" },
        { kind: "del", line: 9, text: "    runs-on: ubuntu-22.04" },
        { kind: "add", line: 9, text: "    runs-on: ubuntu-24.04" },
      ],
    },
  ],
  at: started - 4 * MINUTE,
});
ci.send({
  t: "msg",
  sessionId,
  phase: "end",
  msgId: "plan",
  role: "assistant",
  text: "All three jobs in `ci.yml` now use the new runners. Next I start the workflow on the branch.",
  at: started - 3 * MINUTE,
});

const COMMAND = "gh workflow run ci.yml --ref migrate-runners";
const REQUEST = "approve-ci";
const REPLY =
  "CI is running on the new runners. I'll watch the three jobs and fix what fails.";

function ask(): void {
  ci.send({
    t: "tool",
    sessionId,
    phase: "start",
    callId: "dispatch",
    name: "bash",
    status: "running",
    title: "Starting CI",
    preview: COMMAND,
  });
  ci.send({
    t: "interaction",
    sessionId,
    id: REQUEST,
    payload: {
      kind: "approval",
      tool: "bash",
      reason: COMMAND,
      choices: ["Approve Once", "Approve bash for this session", "Deny"],
      decisions: ["allow", "allow", "deny"],
      terminal: true,
    },
  });
}

async function goOn(): Promise<void> {
  ci.send({
    t: "interactionEnd",
    sessionId,
    id: REQUEST,
    reason: "resolved",
  });
  await Bun.sleep(500);
  ci.send({
    t: "tool",
    sessionId,
    phase: "end",
    callId: "dispatch",
    name: "bash",
    status: "done",
    title: "Starting CI",
    preview: `${COMMAND}\n\n✓ Created workflow_dispatch event for ci.yml at migrate-runners`,
  });
  await Bun.sleep(500);
  const words = REPLY.split(" ");
  for (let count = 1; count <= words.length; count++) {
    ci.send({
      t: "msg",
      sessionId,
      phase: count === 1 ? "start" : count === words.length ? "end" : "update",
      msgId: "reply",
      role: "assistant",
      text: words.slice(0, count).join(" "),
    });
    await Bun.sleep(90);
  }
  await Bun.sleep(300);
  ci.send({
    t: "tool",
    sessionId,
    phase: "start",
    callId: "watch",
    name: "bash",
    status: "running",
    title: "Watching CI",
    preview: "gh run watch --exit-status",
  });
}

ci.conn.onFrame((frame) => {
  if (frame.t !== "interactionReply" || frame.id !== REQUEST) return;
  if (frame.response.kind === "approval" && frame.response.decision === "allow")
    void goOn();
});

Bun.serve({
  hostname: "127.0.0.1",
  port: CONTROL_PORT,
  fetch(request) {
    if (new URL(request.url).pathname !== "/ask")
      return new Response("not found\n", { status: 404 });
    ask();
    return new Response("asked\n");
  },
});
console.log(`Sessions are up. GET http://127.0.0.1:${CONTROL_PORT}/ask asks.`);
