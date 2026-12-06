/// <reference lib="dom" />
// README screenshots: the real app (`mountApp`, its components and CSS) over a
// static store of invented machines, sessions and conversations. Nothing here
// talks to a relay or a host-agent.
//
// Regenerate docs/screenshots/ (each PNG is one viewport screenshot):
//   cd apps/web && bunx vite --host 127.0.0.1 --port 5199 --strictPort
//   http://127.0.0.1:5199/dev/readme-shots.html?shot=sessions      phone-sessions.png
//   http://127.0.0.1:5199/dev/readme-shots.html?shot=conversation  phone-conversation.png
//   http://127.0.0.1:5199/dev/readme-shots.html?shot=question      phone-question.png
//   http://127.0.0.1:5199/dev/readme-shots.html?shot=desktop       desktop.png
// Phone shots: Chromium, viewport 390x844, deviceScaleFactor 2, isMobile and
// hasTouch, plus CDP `Emulation.setTouchEmulationEnabled {enabled: true}` and
// `Emulation.setEmitTouchEventsForMouse {enabled: true, configuration:
// "mobile"}`, so `(pointer: coarse)` matches and Hardpoint sizes its controls
// as on a phone. Desktop: 1440x900, deviceScaleFactor 1, in a tab that never
// had touch emulation (it outlives a reload). Capture once `<html
// data-shot="ready">` is set, `document.fonts.ready` resolved and the finite
// animations (the rail's entrance) finished, plus a second or so for the orbs.
import "../src/zod-jitless";
import "@mystravil/hardpoint/fonts.css";
import "@mystravil/hardpoint/tokens.css";
import "@mystravil/hardpoint/base.css";
import "../src/styles/app.css";
import type {
  CatalogModel,
  InteractionFrame,
  SessionMeta,
  ToolDiffFile,
} from "@omp-remote/protocol";
import { flushSync } from "svelte";
import {
  AppearancePreferences,
  applyAppearance,
} from "../src/core/appearance-preferences";
import { orbStateFor, sessionPulseFor } from "../src/core/session-activity";
import { type MachineSessions, assembleTree } from "../src/core/session-tree";
import type { SessionCatalog } from "../src/core/store";
import type {
  Footer,
  MessageEntry,
  ToolEntry,
  TranscriptEntry,
  TranscriptState,
} from "../src/core/transcript";
import { mountApp } from "../src/ui/app-root";
import { NO_HELD_PROMPTS } from "../src/ui/conversation/session-view";
import type { ControlHandlers } from "../src/ui/handlers";
import type { WorkspaceStore } from "../src/ui/shell/workspace";

const SHOTS = ["sessions", "conversation", "question", "desktop"] as const;
type Shot = (typeof SHOTS)[number];
const isShot = (value: string | null): value is Shot =>
  SHOTS.some((shot) => shot === value);
const asked = new URLSearchParams(location.search).get("shot");
const shot: Shot = isShot(asked) ? asked : "sessions";
/**
 * The desktop shot. Each layout has the height for part of the story. The
 * rail lists the offline machine, which sorts first, in place of an idle
 * laptop session. The conversation: a phone shows the finished turn, its
 * prompt, plan and cards closed; the desktop shows the turn still running,
 * the edit and the test run open, the reply as it streams in and the jobs
 * strip.
 */
const wide = shot === "desktop";

// Dark, as Settings > Appearance sets it.
const appearance = new AppearancePreferences();
appearance.setTheme("dark");
applyAppearance(appearance);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const now = Date.now();

// ── Models ──────────────────────────────────────────────────────────────────

const MODELS: Record<string, CatalogModel> = {
  "claude-opus-4-5": model("anthropic/claude-opus-4-5", "Claude Opus 4.5"),
  "claude-sonnet-4-5": model(
    "anthropic/claude-sonnet-4-5",
    "Claude Sonnet 4.5",
  ),
  "gpt-5": model("openai/gpt-5", "GPT-5"),
};

function model(id: string, name: string): CatalogModel {
  return {
    id,
    name,
    provider: id.split("/", 1)[0] ?? "",
    efforts: ["low", "medium", "high"],
    acceptsImages: true,
  };
}

/** The picker's catalog for a session on `current` (a `MODELS` key). */
function catalog(current: string): SessionCatalog {
  return {
    models: Object.values(MODELS),
    roles: [
      {
        role: "task",
        modelId: "anthropic/claude-sonnet-4-5",
        modelName: "Claude Sonnet 4.5",
        provider: "anthropic",
      },
    ],
    currentId: MODELS[current]?.id,
    currentEffort: "high",
    configured: true,
  };
}

// ── Sessions ────────────────────────────────────────────────────────────────

/** What a current bridge handles (packages/bridge `BRIDGE_CAPABILITIES`). */
const CONTROLS = [
  "closeSession",
  "setMode",
  "renameSession",
  "files",
  "commands",
];

function session(
  id: string,
  project: string,
  title: string,
  modelKey: string,
  startedAgo: number,
): SessionMeta {
  return {
    id,
    cwd: `/home/dev/code/${project}`,
    project,
    model: modelKey,
    modelId: MODELS[modelKey]?.id,
    modelName: MODELS[modelKey]?.name,
    title,
    pid: 4000 + Math.round(startedAgo / MINUTE),
    startedAt: now - startedAgo,
    controls: CONTROLS,
  };
}

const RATE_LIMIT = "s-rate-limit";
const FLAKY = "s-flaky-retry";
const CI = "s-ci-runners";
const OUTAGE = "s-outage-post";
const RSS = "s-rss-links";

const sessions = [
  session(
    RATE_LIMIT,
    "acme-api",
    "Rate limit login attempts",
    "gpt-5",
    38 * MINUTE,
  ),
  session(
    FLAKY,
    "acme-api",
    "Fix flaky retry test",
    "claude-opus-4-5",
    2 * HOUR,
  ),
  session(
    CI,
    "acme-api",
    "Migrate CI to new runners",
    "claude-sonnet-4-5",
    5 * HOUR,
  ),
  session(
    OUTAGE,
    "blog",
    "Draft the outage write-up",
    "claude-opus-4-5",
    3 * HOUR,
  ),
  session(
    RSS,
    "blog",
    "Fix broken RSS feed links",
    "claude-sonnet-4-5",
    26 * HOUR,
  ),
];
const FEATURES: ReadonlySet<string> = new Set([
  "spawnStart",
  "agents",
  "todos",
  "agentChat",
]);
/** When this browser last saw the offline machine, whose sessions all ended. */
const HOMELAB_LAST_SEEN = now - 3 * HOUR;

const machines: MachineSessions[] = [
  {
    machineId: "workstation",
    label: "workstation",
    sessions: sessions.filter(({ id }) => [RATE_LIMIT, FLAKY, CI].includes(id)),
    features: FEATURES,
  },
  {
    machineId: "laptop",
    label: "laptop",
    sessions: sessions.filter(({ id }) =>
      (wide ? [OUTAGE] : [OUTAGE, RSS]).includes(id),
    ),
    features: FEATURES,
  },
  ...(wide
    ? [
        {
          machineId: "homelab",
          label: "homelab",
          sessions: [],
          offline: true as const,
        },
      ]
    : []),
];
const tree = assembleTree(machines);

// ── Transcripts ─────────────────────────────────────────────────────────────

function footer(modelKey: string, streaming: boolean, contextPct = 12): Footer {
  return {
    model: modelKey,
    modelId: MODELS[modelKey]?.id,
    modelName: MODELS[modelKey]?.name,
    thinkingLevel: "high",
    contextPct,
    contextTokens: Math.round(contextPct * 4000),
    contextWindow: 400_000,
    streaming,
    title: "",
  };
}

function transcript(
  entries: TranscriptEntry[],
  foot: Footer,
  jobs?: TranscriptState["jobs"],
): TranscriptState {
  return { entries, footer: foot, title: undefined, jobs, ended: false };
}

let rows = 0;
function say(
  role: "user" | "assistant",
  text: string,
  streaming = false,
): MessageEntry {
  rows += 1;
  return { kind: "message", msgId: `m${rows}`, role, text, streaming };
}

function tool(
  name: string,
  title: string,
  preview: string,
  extra: Partial<ToolEntry> = {},
): ToolEntry {
  rows += 1;
  return {
    kind: "tool",
    callId: `c${rows}`,
    name,
    status: "done",
    title,
    preview,
    done: true,
    ...extra,
  };
}

/**
 * An edit's diff from a unified diff's rows: " " kept, "+" added, "-"
 * removed, and "@@ -a +b" starting a hunk at old line a and new line b (a
 * gap row before every hunk but the first).
 */
function unifiedDiff(path: string, rows: readonly string[]): ToolDiffFile {
  let before = 0;
  let after = 0;
  const lines: ToolDiffFile["lines"] = [];
  for (const row of rows) {
    const hunk = /^@@ -(\d+) \+(\d+)/.exec(row);
    if (hunk) {
      if (lines.length > 0) lines.push({ kind: "gap", text: "" });
      before = Number(hunk[1]) - 1;
      after = Number(hunk[2]) - 1;
      continue;
    }
    const text = row.slice(1);
    if (row.startsWith("-")) {
      before += 1;
      lines.push({ kind: "del", line: before, text });
      continue;
    }
    after += 1;
    if (row.startsWith("+")) lines.push({ kind: "add", line: after, text });
    else {
      before += 1;
      lines.push({ kind: "ctx", line: after, text });
    }
  }
  return { path, lines };
}

const PROMPT = "Rate limit POST /login: 5 tries a minute per IP.";

const READ_LOGIN = tool(
  "read",
  "Reading the login route",
  [
    "src/routes/login.ts",
    "",
    'import { Router } from "express";',
    'import { verifyPassword } from "../auth/passwords";',
    "",
    "export const router = Router();",
    "",
    'router.post("/login", async (req, res) => {',
    "…",
  ].join("\n"),
);

/** The rate-limit session before its question: it looked around and asks. */
function rateLimitAsking(): TranscriptState {
  return transcript(
    [
      say("user", PROMPT),
      READ_LOGIN,
      tool(
        "grep",
        "Finding the Redis client",
        [
          "createClient",
          "",
          "src/lib/cache.ts:3: export const redis = createClient({ url: env.REDIS_URL });",
        ].join("\n"),
      ),
      say(
        "assistant",
        "There is no limiter yet. The API runs as three instances, and `src/lib/cache.ts` already has a Redis client. One decision first:",
      ),
    ],
    footer("gpt-5", true, 6),
  );
}

const PLAN = [
  "**Redis** holds one count for all instances:",
  "",
  "- A fixed window per IP, keyed `login:<ip>`",
  "- The sixth try gets a `429` with `Retry-After`",
  "",
  "```ts",
  "const loginLimit = rateLimit({",
  '  store: redis, max: 5, per: "1m",',
  "});",
  "```",
].join("\n");

/** The rate-limit session after its question: the limiter is in and the
 *  tests passed. On a phone the turn is over; the desktop's still streams
 *  its reply (an orb behind phone-width text reads as noise in a still). */
function rateLimitWorking(): TranscriptState {
  const reply = say(
    "assistant",
    "Both new tests pass, and the dev server picked up the limiter. Checking the rest of the suite next.",
    true,
  );
  return transcript(
    [
      say("user", PROMPT),
      say("assistant", PLAN),
      ...(wide ? [] : [READ_LOGIN]),
      tool("edit", "Putting the limiter in front of login", "", {
        diff: [
          unifiedDiff("src/routes/login.ts", [
            "@@ -1 +1",
            ' import { Router } from "express";',
            '+import { loginLimit } from "../middleware/rate-limit";',
            "@@ -7 +8",
            '-router.post("/login", async (req, res) => {',
            '+router.post("/login", loginLimit, async (req, res) => {',
          ]),
        ],
      }),
      tool(
        "bash",
        "Running the new tests",
        [
          'bun test -t "rate limit"',
          "",
          "(pass) login > rate limit > answers 429 after 5 attempts [8.47ms]",
          "(pass) login > rate limit > sets Retry-After on a 429 [2.19ms]",
          "",
          " 2 pass",
          " 0 fail",
          "Ran 2 tests across 1 file. [96.00ms]",
        ].join("\n"),
      ),
      ...(wide ? [reply] : []),
    ],
    footer("gpt-5", wide, 14),
    wide
      ? {
          running: [
            {
              id: "bg-dev",
              type: "bash",
              label: "bun run dev",
              status: "running",
              startMs: now - 6 * MINUTE - 12 * SECOND,
            },
          ],
          recent: 0,
        }
      : undefined,
  );
}

const resting = (modelKey: string): TranscriptState =>
  transcript([], footer(modelKey, false));

const ASK: InteractionFrame = {
  t: "interaction",
  sessionId: RATE_LIMIT,
  id: "ask-store",
  at: now - 40 * SECOND,
  payload: {
    kind: "ask",
    questions: [
      {
        question: "Which store should the rate limiter use?",
        options: [
          { label: "Redis", description: "Shared by every API instance." },
          {
            label: "In-memory",
            description: "Simplest, but each instance counts alone.",
          },
          { label: "SQLite", description: "Survives restarts on one node." },
        ],
        recommended: 0,
      },
    ],
  },
};

const CI_APPROVAL: InteractionFrame = {
  t: "interaction",
  sessionId: CI,
  id: "approve-ci",
  at: now - 4 * MINUTE,
  payload: {
    kind: "approval",
    tool: "bash",
    input: { command: "gh workflow run ci.yml --ref migrate-runners" },
    choices: ["Approve Once", "Approve bash for this session", "Deny"],
    decisions: ["allow", "allow", "deny"],
    terminal: true,
  },
};

const asking = shot === "sessions" || shot === "question";
const transcripts: Record<string, TranscriptState> = {
  [RATE_LIMIT]: asking ? rateLimitAsking() : rateLimitWorking(),
  // At work: a tool call in flight.
  [FLAKY]: transcript(
    [
      tool("bash", "Running the retry test 50 times", "", {
        done: false,
        status: "running",
      }),
    ],
    footer("claude-opus-4-5", true),
  ),
  [CI]: resting("claude-sonnet-4-5"),
  [OUTAGE]: resting("claude-opus-4-5"),
  [RSS]: resting("claude-sonnet-4-5"),
};
const NONE: readonly InteractionFrame[] = [];
const pending: Record<string, readonly InteractionFrame[]> = {
  [RATE_LIMIT]: asking ? [ASK] : NONE,
  [CI]: wide ? [CI_APPROVAL] : NONE,
};
/** Finished a turn and not looked at yet (the green pulse). */
const finished: Record<string, true> = { [OUTAGE]: true };
/** As `AppStore.needsAttention`: the host flagged it, or a request waits. */
const needsAttention = (id: string): boolean =>
  finished[id] === true || (pending[id] ?? NONE).length > 0;

// ── The workspace ───────────────────────────────────────────────────────────

const listeners = new Set<() => void>();
let selected: string | undefined = shot === "sessions" ? undefined : RATE_LIMIT;
function select(id: string | undefined): void {
  selected = id;
  for (const listener of listeners) listener();
}

const store: WorkspaceStore = {
  tree: () => tree,
  connecting: () => false,
  selectedSession: () => sessions.find((item) => item.id === selected),
  pendingSpawn: () => undefined,
  transcriptFor: (id) => transcripts[id],
  transcriptKnown: () => true,
  pendingInteractions: (id) => pending[id] ?? NONE,
  catalogFor: (id) => ({
    state: "ready",
    value: catalog(sessions.find((item) => item.id === id)?.model ?? ""),
  }),
  sessionPref: () => undefined,
  heldPrompts: () => NO_HELD_PROMPTS,
};
const changes = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

const noop = (): void => {};
const handlers: ControlHandlers = {
  onSelect: (id) => select(id),
  onBack: () => select(undefined),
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
  onInteractionReply: async () => true,
  onRenameMachine: () => true,
  machineLastSeen: (id) => (id === "homelab" ? HOMELAB_LAST_SEEN : undefined),
  connectionStatus: () => "connected",
  appearance,
};

const app = document.getElementById("app");
if (!app) throw new Error("missing #app");
mountApp(app, {
  signIn: undefined,
  workspace: {
    store,
    changes,
    handlers,
    // As main.ts reads them from the store.
    sessionPulse: (id) =>
      sessionPulseFor(
        transcripts[id],
        needsAttention(id),
        (pending[id] ?? NONE).length > 0,
      ),
    orbState: (id) => orbStateFor(transcripts[id], needsAttention(id)),
    connection: "connected",
  },
});
flushSync();

// The desktop shows the edit and the test run open, as a reader opens them.
if (wide)
  for (const card of app.querySelectorAll(".tool-card")) {
    const name = card.querySelector(".tool-name")?.textContent;
    if (name === "edit" || name === "bash")
      card.querySelector<HTMLElement>("summary")?.click();
  }
flushSync();
document.documentElement.dataset.shot = "ready";
