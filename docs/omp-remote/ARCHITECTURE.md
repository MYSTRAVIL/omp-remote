# omp-remote — architecture overview

A component map: which package does what, and how the pieces fit. For user setup see
[`../SELF-HOSTING.md`](../SELF-HOSTING.md); to run a public server see
[`PUBLIC-SERVER.md`](./PUBLIC-SERVER.md); to run the development loop see
[`RUNNING.md`](./RUNNING.md).

## The one-sentence design

A plain `omp` session is made reachable with **zero per-session ceremony** (no `/collab`, no
patched core): a globally-installed OMP **bridge** extension streams its live feed to a
per-machine **host-agent**, which dials **out** to a **content-blind server** (on your LAN
or a VPS); the **phone PWA** reaches the server over WS(S) and runs an end-to-end sealed
channel to each machine's host-agent, one per paired device (a phone and a desktop browser
can watch at once), so the server can never read a transcript or issue a command.

## Data path

```
bridge ⊂ omp session ──loopback IPC──► host-agent ──outbound WSS(E2E-sealed)──► aggregator (content-blind) ◄──WSS(E2E-sealed)── phone PWA
```

Confidentiality and control integrity live entirely in the **device ↔ host-agent** channel
(`@omp-remote/crypto` `SealedChannel`). Every browser or PWA identity (a **device**: an X25519
keypair, shared by all the machines it pairs with) has its own channel to each machine, on
route `machineId/deviceTag`, where the tag is a hash of the device's public key. The route is
AEAD associated data, so a line sealed for one device never opens on another's channel. The
aggregator relays sealed bytes keyed only by the clear `route`, delivering each one only to the
device it names; a fully compromised server leaks only routing metadata, now including
which pseudonymous devices attach to which machine.

### Collab relay

With `agent.collab` on, the host-agent serves the Collab relay itself on
`127.0.0.1:<agent.collabRelayPort>` (default 4317). Only local processes reach it. It is
content-blind: it routes `[4B peerId][sealed]` frames and never decrypts them. Collab traffic
between omp and the agent never leaves the machine. omp's send queue drains at loopback speed,
so a chatty background job no longer ends the room ("collab send backlog exceeded its limit").
Rooms also survive internet drops and aggregator restarts, and the VPS carries only the sealed
phone frames. `omp-remote install` points omp's `collab.relayUrl` at `ws://127.0.0.1:<port>`.
The relay keeps the host-liveness rule: a second host join pings the current host. If it answers
within 3 seconds, the newcomer is refused with 4009. If it stays silent, it is evicted.

The cost: rooms live in the agent process. An agent restart (deploy, crash, reboot) drops every
room. omp reconnects on its own, and each open omp TUI shows a dim reconnecting line. The
aggregator's optional `server.collabRelay` still serves `/r/<roomId>` for omp sessions opened
with the old `collab.relayUrl` and for older agents. New setups do not need it.

## Packages and apps

Every package is `@omp-remote/*`, Bun + TypeScript (strict), ESM. Libraries live under
`packages/`; deployables under `apps/`.

| Component | Location | Role |
|---|---|---|
| `@omp-remote/protocol` | `packages/protocol` | The **single frame contract**: Zod frame schemas + newline-JSON codec; cross-platform loopback IPC (Windows named pipe / Unix socket) under the `@omp-remote/protocol/ipc` subpath (node-only, kept out of the browser bundle); the sealed `SealedFrame` union (`SessionsFrame`/`Uplink`/`Downlink`, incl. `sync`, `spawn`, `attention`); aggregator control + `AttentionMsg`. **All frame changes happen here — never redefined per package.** |
| `@omp-remote/config` | `packages/config` | The `<stateDir>/config.json` schema (`server` and/or `agent` sections) and the owner-only secret paths beside it. |
| `@omp-remote/bridge` | `packages/bridge` | The **OMP extension** installed once into `~/.omp/agent/extensions/`; auto-loads into every session, captures the normalized live feed (`message_*`, `tool_execution_*`, `state`, needs-attention), and injects remote prompt/interrupt. omp also loads it into each subagent (`task`, eval `agent()`, `/tan`; in-process and headless); the bridge never announces a session omp reports as a subagent (`ctx.agent.kind`, omp 18.3.2+; older omp: inferred from the session file sitting under the parent's artifacts dir), so they stay part of the parent's run. Fail-safe: a bridge error never crashes the OMP session. Single conduit for adopted **and** spawned sessions. |
| `@omp-remote/agent` | `packages/agent` | The **host-agent** (machine trust anchor): loopback IPC registry with TTL sweep, `spawnSession` (`--approval-mode`), control routing, the opt-in, secret-gated loopback dev client WS (`agent.devClient` in the config), and the **`Uplink`** — one persistent outbound WS(S) to the server that authenticates with the machine's own token (bounded jittered backoff + re-register on drop) and bridges sessions over one server-side `SealedChannel` per trusted device, on route `machineId/deviceTag`. It serves every device `pairing.json` trusts and reloads that file while running, so `omp-remote pair` and `omp-remote devices remove` take effect within seconds. |
| `@omp-remote/crypto` | `packages/crypto` | Device identity + owner-only pairing store (every trusted device, each with its `pairedAt`; `remove` drops one), the `deviceTag` of a device key, X25519 `crypto_kx` per-pair session keys, XChaCha20-Poly1305 `seal`/`open`, the `SealedChannel` over protocol frames, and the `BlindRelay` proof that the server can neither decrypt nor forge. |
| `@omp-remote/aggregator` | `apps/aggregator` | The **content-blind server**: `BlindRouter` (register/attach/list, directional forward keyed only by the clear `route`, which is `machineId` or `machineId/deviceTag`: each envelope reaches only the clients attached to that machine under that device tag, and a client may only send on its own tag; a bare `machineId` route stays for older agents and web apps; disconnect cleanup); `AggregatorServer` (Bun.serve `/agent`+`/client`, per-machine agent tokens, bounded per-socket buffers, keepalive); sign-in (`/auth/*`: password and passkeys, HMAC session tokens; the server's one plaintext role); pairing (`/pair/*`); and **Web Push** fan-out (`/push/*`; subscriptions are stored with the device tag, and a device-tagged attention pushes only to that device). It learns only the pseudonymous device tag, a hash of the device's public key. Listens on `0.0.0.0:8788` by default. |
| `@omp-remote/cli` | `apps/cli` | The `omp-remote` command: `init`, `run` (server and/or agent in one process), `join`, `pair` (adds a device), `devices` (lists and removes them), `passwd`, `doctor`, `install`, `uninstall`. |
| `@omp-remote/web` | `apps/web` | The **installable PWA**, a Svelte 5 app on the Hardpoint component library: sign-in, one `/client` WS carrying N `SealedChannel`s multiplexed by `route` (one per machine, on `machineId/deviceTag`), the **machine → project → session** tree, the live transcript reducer (pure function over the ordered feed), the control composer + new-session form, Web Push enrolment (the subscription carries this device's tag) + service worker. `bun run build` emits `dist/` (see [The web app](#the-web-app)). |

## The web app

`apps/web` is Svelte 5 (runes) on `@mystravil/hardpoint` (Bits UI underneath). Hardpoint sets the
look.

- **Logic and views are separate.** Everything that is not drawing stays in plain `.ts` modules:
  `src/core/` holds the stores, client, auth, crypto wiring and the transcript reducer; the
  `ui/**` `.ts` files beside a component hold its pure view logic. Components read store data
  through `tracker()` (`ui/tracker.svelte.ts`) and redraw through `ui/per-frame.ts`, at most once
  per animation frame. The contracts for what a component may ask `main.ts` to do are in
  `ui/handlers.ts`.
- **Entry.** `src/main.ts` wires `core/` and mounts `ui/App.svelte` once at `#app`
  (`mountApp` in `ui/app-root.ts`): the sign-in screen while signed out, else `WorkspaceShell`.
  It also mounts three body-level pieces once: Hardpoint's `Toaster`, `NoticeDock` and
  `PairDialog` (a pairing can run before sign-in or over any screen).
- **`ui/shell/`**: `WorkspaceShell` (Hardpoint `ListDetail`: list beside detail from 900 px, a
  back button below), the session list (`SessionTree`, `MachineGroup`, `SessionRow`,
  `TreeFilter`), `SessionHeader`, `SignIn`, `Brand` and `ConnectionStatus`.
- **`ui/dialogs/`**: `DialogHost` renders every workspace dialog. `DialogState` gives each one a
  history entry, so Android's back button closes it. Settings (`SettingsDialog`) is Hardpoint
  `SettingsLayout`, one page per category; the pages are under `dialogs/settings/`, and
  `SettingsPages` gives an open page its own history entry while the layout shows one page at a
  time, so back returns to the category list. The others are `SpawnDialog` (with `SpawnState`),
  `ModelPicker`, `ProjectPicker`, `PastSessions`, `PairDialog`, `UsageDialog` and
  `ConfirmDialog`. `ui/dialogs.ts` (`WorkspaceDialogs`) opens and closes them for the shell.
- **`ui/notices/`**: `NoticeDock` holds `UpdateNotice` and `PushOffer`; `RepairNotice` and
  `HttpNotice` are Hardpoint notices. Hardpoint's `Toaster` shows confirmations only.
- **`ui/conversation/`**: `SessionView` composes the open session from `SessionHeader` (in
  `ui/shell/`), `SearchBar` (logic in `search.ts`), `Transcript`, `InteractionQueue`, `JobsStrip`,
  `Orb` and `Composer`. A transcript row is an `Entry`, `UserBubble` (with `MessageTime` and
  `CopyMessage`), `Markdown`, `Media`, `ToolCard` (`ToolOutput`, `Diff`), `ToolGroup` or
  `Thinking`. A drawing in a reply or an ask form is a `Figure`: an `<img>` with a `data:` URL
  (`figure-svg.ts`), where a browser runs no script and loads nothing, so model-written svg needs
  no sanitizer. A mermaid diagram is laid out in a worker (`mermaid.svelte.ts`) and drawn the same
  way; `MathText` sets a formula with KaTeX. `InteractionQueue` holds `Interaction` and
  `Question`. The composer's parts are `ComposerChips`, `ComposerAttachments` and
  `RecentPrompts`. The view's data and controls are typed in `session-view.ts`.
- **Build.** `bun run build.ts` in `apps/web` (`buildWeb`) runs Vite for the app (`index.html`,
  hashed JS, CSS and fonts) and then `Bun.build` for `src/sw.ts`, a separate bundle so
  `sw.js` shares no chunk with the app. The service worker's precache is its static list plus what
  the app's entry loads by itself; the renderers few replies need (mermaid, KaTeX) load on first
  use, and the worker keeps them from then on. `vite.config.ts` fails the build if our own code
  imports a Node built-in.
  The cache name embeds the git short sha (`__OMP_BUILD_ID__`), so commit before `deploy:web`.
  A full build ends with `version.json` (`{"build": <id>}`). The server watches it (`WebBuildWatch`:
  `webRoot` for a rebuild in place, its parent for a symlink flip) and sends the id as the clear
  `webBuild` control to each `/client` socket as it opens and to all of them when it changes. A page
  on another build has its service worker update; `controllerchange` then applies the reload policy.
  `build.ts --preview` and `deploy:web --preview` make a phone-review build under `/preview/`
  with no service worker, no manifest and no `version.json`.
- **Tests.** `bun test` loads `apps/web/test/svelte-preload.ts` (root `bunfig.toml`). It compiles
  `.svelte` files and pins the browser builds of Svelte, Hardpoint and `esm-env`. Component tests
  mount a component under happy-dom and assert on roles, names and text. A Hardpoint `Dialog`,
  `ImageViewer` or `Menu` mounts its layers closed on its first open and opens them one tick
  later, so a test flushes and awaits a `tick()` before it flushes again (or awaits two ticks).

## How a request flows

- **List sessions.** Each host-agent seals a `SessionsFrame` snapshot; the PWA decodes it per
  machine and assembles the tree (sort: machine label → project → session start). A
  late device attaching to a steady machine says a sealed hello; the `Uplink` acks it, and
  the ack makes the phone send a sealed `{t:"sync"}` that the `Uplink` answers with the replay.
  Every replay comes bracketed by `replayStart` … `replayEnd` (session list, each session's
  newest retained rows, pending interactions, images, each session's unsettled attention), and every
  device attached to the machine hears it on its own channel. At `replayEnd` a phone retires the interactions and
  waits it showed from that machine that the replay did not re-send (they settled while it
  could not hear), with their holds.
  `replayStart` also carries the agent's `build` (the short git commit of its checkout, read once
  at start with `git rev-parse --short HEAD`; absent outside git) and `version` (package version),
  both optional, which Settings > About lists per machine and flags when the commit differs from the
  web app's own build id (`__OMP_BUILD_ID__`). `agent_listening` logs the same two for `omp-remote doctor`.
  `replayStart.features` and each session's `controls` say what the agent and the session's
  bridge support; see Capability gates below. The replay also carries each session's latest `modes`,
  `commands`, `agents` and `todos`, and the machine's `projectIcons`: each project root the
  session list names (a linked worktree's main checkout, else the session's cwd), under the
  heading the list shows for it, with its `icon.svg`, else `icon.png` (at most 32 KB; Coral
  reads the same convention). The agent reads them from its disk only when that set of roots
  changes. The phone keeps them by machine and heading (`core/project-icons.ts`) and draws each
  as an `<img>` in its own colours (`ui/shell/ProjectIcon.svelte`) beside the project's name.
  A replay sends at most 100 rows or about 64 KB of a session's transcript (reaching further
  back only to the echo of a phone prompt the agent's `PromptTracker` still records, so the
  phone confirms it) and says
  `transcriptTrimmed` when older rows stay behind; the phone's "Load earlier messages" sends
  `transcriptFetch {before}`, a read the agent answers with one `transcriptPage` batch.
  Sealed envelopes carry a per-instance epoch and counter in the AAD, so the relay cannot
  replay them (`packages/crypto/src/sealed-channel.ts`).
- **View a transcript.** The bridge feed (`msg`/`tool`/`state`) is sealed out and reduced by
  the PWA's pure transcript reducer into streaming text, tool-call cards, and a footer.
  The host-agent retains what it replays in memory only. Every time a bridge (re)connects,
  it re-sends what an agent that restarted lost: the IPC feed its recent transcript, read
  from omp's session (`ctx.sessionManager.getBranch()`, under the ids its live frames use),
  and its still-pending interactions; either role its catalog, job list and (IPC feed)
  footer. A Collab room re-sends its snapshot to the agent's rejoining guest. A guest the
  host sheds for falling behind (omp 18.18.7+, `error {resync: true}`) says `hello` again on
  its socket within omp's auto-rejoin budget (pi-wire `takeAutoRejoin`, 3 per 5 minutes) and
  drops host frames until the welcome; past the budget it leaves the room until the budget
  has room. Answers omp has not ended, and a Stop within its 10 s hold, go again after a
  shed or a closed socket (omp ends an answer it already took); others wait as held commands.
  omp's `/clear` (`session_clear`, omp 18.20.1+) empties a session in place under the same
  id; a Collab room never tells its guests. The bridge, in both modes, sends
  `transcriptCleared {at}` with the time of omp's reset boundary, and again on every
  (re)connect while the branch holds it. The agent keeps the latest per session, forgets the
  rows it retains from then or before (tool cards carry an `at` too), drops such rows from
  later frames (a Collab snapshot is the whole session file) and replays the clear ahead of
  the session's rows; the phone drops its host rows from then or before.
  Since omp 19.4.9 a desk rewind (Esc Esc, `/branch`, `/rewind`), `/tree` and a turn's
  Edit and Retry move the active branch in place: same id, same file, `session_tree`. The
  rows only the old branch held go in a `transcriptRewound {dropped}` (row keys): from the
  IPC-feed bridge on `session_tree` (with the rows only the new branch holds after it, and
  again on every reconnect), and from the Collab translator, which follows each entry's
  `parentId`: a snapshot shows only the branch the last entry selects, and a live entry
  under an earlier one is a move. The agent forgets the dropped rows, their outputs and
  images, and names them in each replay until a row comes back; the phone drops them.
- **Control (prompt / interrupt / spawn).** The signed-in PWA seals a control frame (no
  per-action passkey check since 2026-09-24); the aggregator relays it blind; the `Uplink` opens it and routes
  to the owning session's bridge (`deliverDownlink`), or `spawnSession` for `spawn`.
  The PWA sends it at once only over a link known live (`PhoneClient.sendControl`): an ack
  on the current socket, a line within the keepalive interval plus the pong deadline, no
  resume probe pending. Otherwise it holds the frame unsealed per machine, probes or
  redials, and seals it to the agent epoch the next ack verifies, ahead of that ack's
  `sync`. An agent whose `replayStart` says `controlAcks` gets each frame with a
  phone-made `clientId` and answers `controlAck {clientId}` once it handled, forwarded or
  refused it. The phone keeps the frame until then: an ack overdue by 3 s holds it again,
  probes the link, and the next ack sends it again. The agent acts on one id once (prompts
  through the `PromptTracker`, other controls through `ControlIds`: 1024 ids, 10 min, in
  memory) and acks a repeat without acting. `sendControl` resolves true on the ack, so
  "Interrupt sent" and a dismissed approval mean the host has them. A frame expires 60 s
  after it was taken (an interrupt 10 s after the tap, so a late Stop never stops the next
  turn) and is never sent again; a dropped prompt's echo shows "not delivered". Toward an
  agent without `controlAcks` each frame goes once, as before.
  `setMode` and `renameSession` are control frames: they carry a `clientId` and get a `controlAck`.
- **A prompt omp drops.** Every phone prompt reaches omp through the bridge's
  `pi.sendUserMessage`, in both modes. A Collab session never sends one as the guest's
  `prompt` frame: the translator maps it to nothing, and omp's host would answer a dropped
  guest prompt with an `error` frame that the translator discards. Since omp 18.18.2 the call
  answers with a promise that rejects with `PromptDroppedError` when omp drops the message
  before a turn begins (an abort that lands as it arrives, or the cost cap, which the error's
  message names). The bridge watches that answer and never awaits it: an idle send settles
  only when its turn ends, so waiting would hold every later prompt back. A drop returns as
  `controlError` (action `prompt`, code `control-failed`, the `clientId`) saying "omp dropped
  the message before the agent got it." and omp's reason when it names one. The agent forgets
  the prompt, so a Resend goes through, and the phone marks the bubble "not delivered". Any
  other rejection (no model or credential) returns the same way as "omp did not take the
  message.", without omp's text. The log has `prompt_dispatch_dropped` (mode and route, never
  the reason). Not watched: a skill (`sendMessage` answers nothing) and the objective a goal
  start sends. An omp before 18.18.2 answers nothing, so nothing is reported.
- **Spawn.** `spawnSession` checks the phone's `cwd`, model, thinking level and resume id
  before anything starts, then opens omp where the frame's `openIn` says, else
  `agent.spawnIn` (default `terminal`). `terminal` is Windows Terminal (`wt.exe -w new
  new-tab -d . -- omp …`, conhost without it), Terminal.app or `x-terminal-emulator`.
  `vscode` hands the launch to the [omp-manager](https://github.com/MYSTRAVIL/vscode-omp-manager#readme)
  VS Code extension through launch-request files in omp's agent dir
  (`packages/agent/src/vscode-launch.ts`): a request the project's open window may claim
  within 1.5 s, else a new window opened on the project and a second request it claims
  within 40 s, else the terminal. A request carries omp's arguments, the agent's
  `OMP_REMOTE_*` variables and `OMP_REMOTE_SPAWN_ID`, so the session gets the mode and
  correlation a terminal launch gives it. `replayStart.spawnTargets` tells the phone the
  default and whether VS Code is available (omp-manager's handler file is valid);
  `session_spawned` logs the `route` taken and, for a terminal fallback, why.
  A `spawn` may carry `start` (`plan`, or `goal` with an `objective`), sent only to an agent
  whose `features` lists `spawnStart`. The agent holds it by `spawnId` for up to 120 s (dropped
  when the launch fails) and sends the new session's bridge one `setMode` `enter` as soon as
  that bridge connects, whichever role it has. If the bridge's hello lacks `setMode`, the phone gets
  the `unsupported` `controlError`. The bridge's busy retry covers a session omp is still restoring.
- **Attention.** The bridge derives "needs input"; the `Uplink` emits a content-free clear
  trigger alongside the sealed `AttentionFrame`: one `attention` message per trusted device,
  its notice sealed with that device's notify key and tagged with the device. The aggregator
  sends a **payloadless** Web Push to the subscriptions registered with that device tag only
  (a subscription or an attention without a tag, from an older web app or agent, matches
  everything, as before). Session identity lives only inside the sealed frame — zero content
  at the edge. The
  host-agent stamps each attention and interaction with the host time it began (`at`), keeps
  each session's latest unsettled attention and replays it; the agent, the phone and the
  push clear a wait on the same frames (`attentionSettledBy`).
- **Approvals.** An `approval` interaction lists its answers as exact labels (`choices`) and
  what each does (`decisions`, `allow`/`deny`). They are omp's own, in omp's order. On Collab
  omp mirrors its permission select to the room: omp 18.18.9+ flags each one `approval: true`
  (older omp: the unmarked select titled `Allow tool: `). In an IPC-feed session the bridge
  relays omp's tool approval (`tool_approval_requested`, omp 19.4.3+) when omp says the call is
  `answerable`, answers the phone's pick with `ctx.resolveToolApproval`, withdraws the card on
  `tool_approval_resolved` or the call's abort, and asks again on attach about
  `ctx.getPendingToolApprovals()`. One only the desk can answer (provider safety checks, a
  restricted folder, an older omp) sends an `approval` attention instead. A tool approval offers
  the directory/file grants, their `Always` forms, `Approve Once` (or `Approve` without grants),
  `Approve <tool> for this session`, `Deny`; a `cfg://` change (Collab) `Always for this session`,
  `Allow once`, `Deny`. A permission select without `Deny` (the auto-QA consent's `Yes`/`No`)
  stays a question answered by its labels. The reply carries the required `decision` and, from
  newer phones, the picked `choice`; the agent (Collab) or the bridge (IPC feed) answers omp with
  that choice when the request offered it and it agrees with `decision`, otherwise the least
  allow (`Approve Once`/`Approve`, or the preselected `Allow once`) or `Deny`. A phone without
  `decisions` can answer only labels named `Approve` or `Deny` (others are disabled), so it
  never sends a wrong decision. Bridges before 2026-12-04 ran their own gate with only
  `Approve`/`Deny`.
- **Capability gates.** Two fields tell the phone what a peer can do. `SessionMeta.controls`,
  set only for a session whose bridge is connected, is that bridge's hello `capabilities`: `closeSession`, `setMode`,
  `renameSession`, `files`, `commands`. The agent forwards `closeSession`, `setMode` and
  `renameSession` only to a bridge whose hello lists that name (an older bridge's decoder
  drops the socket on an unknown frame). Otherwise it answers `controlError` (`close-unsupported`
  for `closeSession`, `unsupported` for the others) and the message says to restart omp once.
  `files` and `commands` gate prompt content, not frames, so only the phone checks them: it
  offers any file only when `controls` lists `files`, and a command list and
  `PromptFrame.command` only when it lists `commands`. `replayStart.features` gates what the
  agent does itself: `spawnStart`, `agents`, `todos`. An older agent omits both fields.
- **Modes.** The bridge sends a `modes` frame (`plan`, `precise` and `goal` status, the goal's
  objective, token budget, tokens and time used, and `controllable`; `precise` only from omp
  19.6, whose state has it) on connect, on reconnect, after a
  session switch, on omp's `mode_changed` and on `goal_updated`. The goal's usage rides along
  only while it belongs to the current objective. `controllable` is false when `ctx.sessionModes`
  is missing (not an interactive session) or omp answers `disabled`
  (`extensionHandlers.modeControl` off); the phone then shows the modes and offers no switch. The
  host-agent keeps the latest `modes` per session and replays it. The phone's `setMode`
  (`plan` enter/exit; `precise` exit; `goal` enter/pause/resume/drop) is a control frame, so it
  gets the same `clientId` and ack as the others. The bridge calls `ctx.sessionModes.set`. omp
  lets one of plan, precise and goal be on, and refuses plan or goal (`conflict`, "Exit precise
  mode first.") while precise is on. The bridge then sends precise `exit` and the switch again,
  because the phone asked for that mode; precise mode holds no state to lose. The phone offers
  precise only as a way out: only the desk enters it. A goal `enter`
  needs an `objective` (at most `GOAL_OBJECTIVE_MAX`, 4000 characters) and is refused without
  one before omp sees it. Once omp enters goal mode, the bridge sends the objective with
  `pi.sendUserMessage`, as `/goal <objective>` does at the desk; omp itself starts no turn on
  a transition. A refusal returns as `controlError` with action `setMode`, code
  `control-failed`, omp's message and the `clientId`. A `busy` refusal (a turn, a compaction or
  another transition runs, or a new session is still restoring its modes) is held, one per
  session; a newer `setMode` replaces it. The bridge retries it on `mode_changed`, `agent_end`
  and `session_compact`, and on a timer after 250, 500, 1000, 2000, 4000 and 8000 ms (omp
  emits no event when a new session finishes restoring its modes). After the last retry the
  phone gets omp's message.
- **Commands.** The bridge sends a `commands` frame (on connect and after a session switch;
  kept and replayed) listing what a phone can run: skills (`skill:<name>`, from
  `pi.getCommands()`) and markdown commands and prompt templates (from omp's own discovery).
  An extension cannot run omp's built-in slash commands, and `pi.sendUserMessage("/x")` sends
  literal text, so none is listed. TypeScript and MCP commands that `getCommands` reports as
  `prompt` run only inside omp and are left out, and so is any name they shadow at the desk.
  The bridge reaches omp's discovery and expansion (`discoverSlashCommands`,
  `discoverPromptTemplates`, `expandPromptTemplate`, `buildSkillPromptMessage`) through a lazy
  import of omp's root exports. If that import fails, the phone gets an empty list and the
  bridge logs once. The phone sends `PromptFrame.command {name, args}` with `text` still the
  typed `/name args`. The agent sends it only to a bridge whose hello lists `commands`; for any
  other it answers `controlError` (action `prompt`, code `unsupported`, the `clientId`) and
  records no delivery, because an older bridge would send the typed text to the model. The bridge
  expands the command as omp would at the desk: a skill goes out as omp's
  own `skill-prompt` custom message (attributed to the user, `details.prompt` holding what the
  user typed); a markdown command or template goes out as a plain user message, with the
  markdown command tried first. The command honours the prompt's send mode, takes attachments
  like a plain prompt and reaches omp in arrival order. An unknown name returns `controlError`
  with action `prompt` and the `clientId`. The echo of a skill carries what the user typed (the
  Collab translator shows the `skill-prompt` entry as the user's message, not a system notice),
  so the `PromptTracker` matches it by that text. A prompt command's echo carries the expanded
  text. Before it hands that text to omp, the bridge sends the agent a `promptExpanded
  {sessionId, clientId, text}` frame (IPC only, never relayed to a phone), and the tracker then
  matches the user message by that exact text, with attachment notes stripped as for any prompt.
  A bridge older than this frame never sends it, and its command prompt stays unmatched until the
  tracker drops it after an hour, as it does any waiting command.
- **Subagents and todos.** Collab sessions only; the IPC bridge sends neither. The translator
  turns `welcome.agents`, `agents` and the mirrored `task:subagent:progress` bus traffic into
  an `agents` frame: one `AgentRow` per main or sub agent (`name` is the last dotted part of
  omp's agent id, the unique name it was spawned under; `type` is its agent definition, which
  omp sends as `displayName`; `status` is omp's own string, such
  as `running`, `idle`, `parked`, `aborted`; `hasTranscript`; `tokens`; and `activity`, a one-line
  current tool or intent, set only while the agent runs and cut to 300 characters). The Collab
  adapter sends the frame at most once per second per session, holding the latest state to the
  end of the second; a change to the set of agents or to any status goes at once, and a held frame
  is dropped on `bye` and on stop. None goes while the list holds only the main
  agent. The cap is 200 rows (the main agent and the most recently active subagents stay).
  The agent keeps the latest `agents` frame and replays it. A phone reads one subagent's
  transcript with `agentTranscriptFetch {agentId, reqId}`, a read like `transcriptFetch`, not a
  control. The Collab adapter sends omp a `fetch-transcript`, pages the subagent's session
  file, and answers one `agentTranscript {reqId, frames, older, error?}` that no phone replays:
  the newest settled `msg`/`tool` rows, oldest first, under the parent session's id, at most
  `AGENT_TRANSCRIPT_MAX_ROWS` (150) rows and `TRANSCRIPT_PAGE_CHARS` (64K characters of JSON; the
  newest row always goes). `older` says rows were left out. A first fetch of a subagent reads only
  the last 1 MiB of its file: it asks omp for a position past the end, which omp answers with the
  file size. A line over omp's 4 MiB read cap is skipped without an error to the phone. A call whose result
  is not read yet ends `running` while its agent runs and `interrupted` otherwise. The adapter
  keeps what it read for the 16 most recently fetched subagents, and a later fetch reads only
  what the file gained. A failure comes back as `error` with no frames: the session is
  reconnecting, omp did not answer within 30 s, the session went away, or omp could not read
  the file. A session without Collab answers that its subagent transcripts are unavailable. A
  phone sends one subagent a message with `agentChat {agentId, text}`, a control (acked, offered
  only when `replayStart.features` lists `agentChat`). The Collab adapter hands it to omp as
  `agent-cmd chat`; omp revives a parked subagent and steers it, and answers only a failure, as an
  `error` to the guest that the adapter reports as a `controlError` naming the chat's `clientId`.
  A chat waits out a rejoin like an answer but is never sent twice. A
  `todos` frame carries omp's todo list (`phases` of `tasks` with omp's `status`) as the `todo`
  tool last left it; it is read-only, kept and replayed, and an empty `phases` clears the list.
  The translator sends it when a `todo` call ends (except `view`, which changes nothing), and
  after a snapshot's last chunk when the snapshot holds a `todo` result.
- **Rename.** `renameSession {name}` is a control frame sent only to a session whose `controls`
  lists `renameSession`. The bridge calls `pi.setSessionName`, so the name shows at the desk
  and in omp's resume picker, and sends the new title in `state`. A name the user gave
  (`titleSource` `user`) overrides the pinned generated title. A `/rename` at the desk fires no
  extension event, so the bridge also listens to the session manager's `onSessionNameChanged`.
  A blank name or an omp failure returns `controlError` with action `renameSession`.
- **Files.** The bridge saves a phone transfer of any type other than an image to a file on the
  host (`<tmpdir>/omp-remote-uploads/<sessionId>/…`), because models take only text and images.
  The prompt then ends with one note line per saved file,
  `[Attached video: <path> (<mime>, <size>)]` for `video/*` or
  `[Attached file: <path> (<mime>, <size>)]` for any other type (`attachedFileNote`,
  `AttachedFile` in `packages/protocol/src/messages.ts`), so the agent opens the file with its
  own tools. `normalizePromptText` drops trailing notes of either kind in any order, so echo
  matching still works. Limits by type (`maxResourceBytes`): `MAX_RESOURCE_BYTES` 8 MiB for
  images, `MAX_VIDEO_BYTES` 256 MiB for videos, `MAX_FILE_BYTES` 32 MiB for everything else.
- **Sign-in and link health.** A sign-in is an HMAC session token (1 h, or 30 days with
  "Keep me signed in"). The PWA renews it (`POST /auth/session/renew`) once less than half
  its lifetime remains, so a sign-in in use does not lapse; a token the relay refuses
  (expired, signed out everywhere, passkey revoked, password changed) ends it, and an
  expired one says so (close 4401, reason "expired"). Dials that never open look like a
  dead link, so the PWA asks `GET /auth/session` at the second failed dial in a row and
  again at each failed dial whose backoff wait is at its cap. The PWA's socket and the host
  `Uplink` each expect a line from the relay within 10 s of every 30 s ping, and redial a
  half-open socket when none comes. While a control frame is held or its ack is overdue,
  the connection dot says "Checking connection…" and a held prompt "waiting for
  connection…".

## Invariants (enforced; do not fight)

- **Content-blind aggregator** — reads only the clear `route` (`machineId` or
  `machineId/deviceTag`) and the pseudonymous per-device tag a client attaches with; never
  parses/logs/persists plaintext, never holds session/room keys.
- **Machines dial out** — no inbound ports on host machines; no VPN on the phone path.
- **One frame contract** — `@omp-remote/protocol`; every inbound frame is Zod-parsed, never
  cast.
- **Bridge failures are contained** — never crash the OMP session.
- **Cross-platform** — Windows named pipes and Unix sockets both supported.
- **Vetted crypto only** — libsodium primitives, `@simplewebauthn/*` for WebAuthn; no
  substitutes.
