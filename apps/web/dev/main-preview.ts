/// <reference lib="dom" />
// The real workspace over invented sessions, one for each state an orb shows
// and each way a row rests. The rows read their frames as main.ts does; open
// one for the orb behind its conversation.
//   cd apps/web && bunx vite --host 127.0.0.1 --port 5199 --strictPort
//   http://127.0.0.1:5199/dev/main-preview.html?theme=light&open=running
// `theme` is dark (the default), light or system; `open` is a session's id.
import "../src/zod-jitless";
import "@mystravil/hardpoint/fonts.css";
import "@mystravil/hardpoint/tokens.css";
import "@mystravil/hardpoint/base.css";
import "../src/styles/app.css";
import type { InteractionFrame, UplinkFrame } from "@omp-remote/protocol";
import {
  AppearancePreferences,
  applyAppearance,
} from "../src/core/appearance-preferences";
import { sessionOrb, sessionPulseFor } from "../src/core/session-activity";
import { AppStore } from "../src/core/store";
import { mountApp } from "../src/ui/app-root";
import type { ControlHandlers } from "../src/ui/handlers";

const query = new URLSearchParams(location.search);
const appearance = new AppearancePreferences();
const theme = query.get("theme");
appearance.setTheme(theme === "light" || theme === "system" ? theme : "dark");
applyAppearance(appearance);

type StateFrame = Extract<UplinkFrame, { t: "state" }>;
type Payload = InteractionFrame["payload"];
interface Row {
  id: string;
  title: string;
  /** What its state says beside a running turn. */
  state?: Partial<StateFrame>;
  /** The call it is in. */
  tool?: string;
  /** The message that streams, by its role. */
  streams?: "assistant" | "thinking";
  /** A subagent of it runs. */
  subagent?: true;
  asks?: Payload;
  /** Its last turn failed. */
  failed?: true;
  /** Its host flagged a finished turn. */
  finished?: true;
}

const ROWS: readonly Row[] = [
  { id: "thinking", title: "Plan the new bridge", streams: "thinking" },
  { id: "searching", title: "Find the slow query", tool: "grep" },
  { id: "running", title: "Run the release gate", tool: "bash" },
  { id: "composing", title: "Write the changelog", streams: "assistant" },
  { id: "waiting", title: "Port the parser", tool: "wait", subagent: true },
  {
    id: "paused",
    title: "Tidy the docs",
    state: { busy: "retrying", busyUntil: Date.now() + 3_600_000 },
  },
  {
    id: "question",
    title: "Pick a colour",
    asks: {
      kind: "ask",
      questions: [
        {
          question: "Which colour?",
          options: [{ label: "Titanium" }, { label: "Black" }],
        },
      ],
    },
  },
  {
    id: "approval",
    title: "Publish the package",
    tool: "bash",
    asks: {
      kind: "approval",
      tool: "bash",
      input: { command: "npm publish" },
      choices: ["Approve", "Deny"],
      decisions: ["allow", "deny"],
      terminal: true,
    },
  },
  { id: "desk", title: "Sign in to GitHub", state: { deskWait: "A dialog" } },
  { id: "idle", title: "Idle, connected", state: { streaming: false } },
  {
    id: "finished",
    title: "Finished a turn",
    state: { streaming: false },
    finished: true,
  },
  {
    id: "failed",
    title: "Hit a usage limit",
    state: { streaming: false },
    failed: true,
  },
];

const MACHINE = "workstation";
const MODEL = "Claude Opus 4.5";
const REPLY =
  "The bridge keeps one connection per session, so a lost frame stalls only that one. I moved the retry into the link and left the rest of the contract alone.";

const store = new AppStore();
store.setMachineList([MACHINE]);
store.applyFrame(MACHINE, {
  t: "sessions",
  sessions: ROWS.map(({ id, title }, i) => ({
    id,
    cwd: "/home/dev/code/acme-api",
    project: "acme-api",
    model: MODEL,
    title,
    pid: 100 + i,
    startedAt: i,
  })),
});
for (const row of ROWS) {
  const sessionId = row.id;
  const send = (frame: UplinkFrame) => store.applyFrame(MACHINE, frame);
  const say = (
    role: string,
    text: string,
    phase: "end" | "update" = "end",
    kind?: string,
  ) =>
    send({
      t: "msg",
      sessionId,
      phase,
      msgId: `${role}-${phase}`,
      role,
      text,
      ...(kind === undefined ? {} : { kind }),
    });
  say("user", `${row.title}.`);
  say("assistant", REPLY);
  send({
    t: "state",
    sessionId,
    model: MODEL,
    streaming: true,
    title: row.title,
    ...row.state,
  });
  if (row.streams) say(row.streams, `${REPLY} Next come the tests.`, "update");
  if (row.failed)
    say("system", "Usage limit reached (429)", "end", "turn-error");
  if (row.tool)
    send({
      t: "tool",
      sessionId,
      phase: "start",
      callId: "call",
      name: row.tool,
      status: "running",
      title: row.title,
      preview: "",
    });
  if (row.subagent)
    send({
      t: "jobs",
      sessionId,
      recent: 0,
      running: [
        {
          id: "scout",
          type: "task",
          label: "Map the callers",
          status: "running",
          startMs: Date.now() - 95_000,
        },
      ],
    });
  if (row.asks)
    send({ t: "interaction", sessionId, id: "ask", payload: row.asks });
  if (row.finished) send({ t: "attention", sessionId, reason: "idle" });
}
store.select(query.get("open") ?? undefined);

const noop = () => {};
const handlers: ControlHandlers = {
  onSelect: (id) => store.select(id),
  onBack: () => store.select(undefined),
  onOverlay: () => ({ dismiss: noop }),
  onPrompt: async () => true,
  onInterrupt: async () => true,
  onServiceTier: async () => true,
  onSetModel: async () => true,
  onSetThinkingLevel: async () => true,
  onCompact: async () => true,
  onCloseSession: async () => true,
  onUpload: async () => "resource",
  onSpawn: async () => true,
  onCancelSpawn: noop,
  onInteractionReply: async (sessionId, id) => {
    store.dismissInteraction(sessionId, id);
    return true;
  },
  onRenameMachine: () => true,
  connectionStatus: () => "connected",
  appearance,
};

const app = document.getElementById("app");
if (!app) throw new Error("missing #app");
mountApp(app, {
  signIn: undefined,
  workspace: {
    store,
    changes: store,
    handlers,
    sessionPulse: (id) =>
      sessionPulseFor(
        store.transcriptFor(id),
        store.needsAttention(id),
        store.pendingInteractions(id).length > 0,
      ),
    orbState: (id) =>
      sessionOrb(
        store.transcriptFor(id),
        store.pendingInteractions(id),
        store.needsDeskApproval(id),
      ),
    connection: "connected",
  },
});
