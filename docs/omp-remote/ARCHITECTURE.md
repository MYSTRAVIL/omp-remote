# omp-remote: architecture overview

This is a map: which package does what, and how the pieces fit. The details live in the code,
mostly in the comments on each frame in `packages/protocol/src/frames.ts`. For user setup see
[`../SELF-HOSTING.md`](../SELF-HOSTING.md), for a public server
[`PUBLIC-SERVER.md`](./PUBLIC-SERVER.md), for the development loop [`RUNNING.md`](./RUNNING.md).

## The design in short

A plain `omp` session becomes reachable with no ceremony per session and no patched core. A
globally installed OMP **bridge** extension connects each session to the machine's
**host-agent**. The agent dials **out** to a **content-blind server**, on your LAN or a VPS. The
**phone PWA** reaches that server over WS(S) and runs an end-to-end sealed channel to each
machine's agent. Several devices, such as a phone and a desktop browser, can watch at once.

## Data path

```
bridge in omp session ──loopback IPC──► host-agent ──outbound WS(S), E2E-sealed──► server (content-blind) ◄──WS(S), E2E-sealed── phone PWA
```

Confidentiality and control integrity live in the **device to host-agent** channel
(`SealedChannel` in `@omp-remote/crypto`). A **device** is one browser or PWA identity: an X25519
keypair, shared by all the machines it pairs with. It has its own channel to each machine, on
route `machineId/deviceTag`; the tag is a hash of its public key. The route is part of the
AEAD associated data, so a line sealed for one device never opens on another's channel. An epoch
and a counter in the same data stop the server from replaying recorded lines.

The server reads only the clear `route` and a few clear control messages. It learns which
pseudonymous devices attach to which machine, and when. It cannot read a transcript or forge a
command through the relay. It also serves the web app, so a hostile server could ship malicious
client code: see the threat model in [`SECURITY.md`](../../SECURITY.md).

### Collab relay

The bridge has two modes. By default (the IPC feed) it carries everything: transcript, questions
and controls. With `agent.collab` on, omp hosts each session as a Collab room and the agent joins
it as a guest. The room then carries the transcript, questions, their answers and Stop. Prompts
and the other controls still go through the bridge.

The agent serves the relay for those rooms itself, on `127.0.0.1:<agent.collabRelayPort>`
(default 4317). It routes `[4B peerId][sealed]` frames and never decrypts them. omp's send queue
drains at loopback speed, and rooms survive internet drops and server restarts. The cost: an agent
restart drops every room until omp reconnects. A second host join pings the current host. If that
host answers within 3 seconds, the newcomer is refused (4009); if not, the old host is evicted.
The server's optional `server.collabRelay` serves the same relay for older setups.

## Packages and apps

Everything is Bun, strict TypeScript and ESM, named `@omp-remote/*`.

| Location | Role |
|---|---|
| `packages/protocol` | The **single frame contract**: Zod schemas for every frame, the newline-JSON codec, the clear server controls and the sealed envelope. Also what both ends share: the Collab relay, the prompt record, the form reader. Loopback IPC (Windows named pipe or Unix socket) is node-only, under `@omp-remote/protocol/ipc`. |
| `packages/config` | The schema of `<stateDir>/config.json` (`server` and/or `agent` sections) and the paths of the owner-only secrets beside it. |
| `packages/bridge` | The **OMP extension**, installed once into `~/.omp/agent/extensions/`. It loads into every session, adopted or spawned from the phone, and is the one conduit for prompts and controls. It never announces a subagent as a session. A bridge error never crashes the OMP session. |
| `packages/agent` | The **host-agent**, the machine's trust anchor: session registry, replay, control routing (`service.ts`), phone spawns, Collab guest and relay, push decisions (`notifier.ts`). `Uplink` keeps one outbound socket to the server, authenticated with the machine's own token, with one `SealedChannel` per trusted device. It rereads `pairing.json` while running, so `pair` and `devices remove` take effect within seconds. An opt-in dev client listens on loopback (`agent.devClient`). |
| `packages/crypto` | Device identity and tag, the pairing ceremony and store, X25519 `crypto_kx` session keys, XChaCha20-Poly1305 `seal`/`open`, `SealedChannel`, the push notice key. |
| `apps/aggregator` | The **content-blind server**. `BlindRouter` forwards each envelope by its route: an agent's line reaches only that device, and a device may send only on its own tag. (A bare `machineId` route stays for older agents and apps.) Around it: sign-in (`/auth/*`: password, passkeys), pairing (`/pair/*`), Web Push (`/push/*`), and the web app's files. Listens on `0.0.0.0:8788` by default. |
| `apps/cli` | The `omp-remote` command: `init`, `run`, `join`, `pair`, `devices`, `passwd`, `doctor`, `install`, `uninstall`. |
| `apps/web` | The **installable PWA**. One `/client` socket carries one `SealedChannel` per paired machine. |

## The web app

`apps/web` is Svelte 5 (runes) on `@mystravil/hardpoint`, which sets the look.

- **Logic and views are separate.** `src/core/` holds what is not drawing: the store, the client,
  auth, push and the transcript reducer. The `.ts` files beside a component in `src/ui/` hold its
  pure view logic. Components read the store through `tracker()` (`ui/tracker.svelte.ts`) and
  redraw at most once per frame (`ui/per-frame.ts`). `ui/handlers.ts` types what a component may
  ask of `main.ts`.
- **Entry.** `src/main.ts` wires `core/` and mounts `ui/App.svelte`: the sign-in screen, else
  `WorkspaceShell`. It also mounts `Toaster`, `NoticeDock` and `PairDialog` once on the body.
- **`ui/shell/`** holds the workspace frame: the session list beside the open session from 900 px,
  one at a time below. The list shows machine, project, session. When a new build waits for a
  reload, "Update now" shows at its foot.
- **`ui/conversation/`** holds one open session. `SessionView` composes `Transcript`,
  `InteractionQueue` (questions and approvals), `JobsStrip` and `Composer`; `AgentView` covers it
  with one subagent's transcript. Model-written svg and mermaid are drawn as an `<img>` with a
  `data:` URL, where a browser runs no script and loads nothing.
- **`ui/dialogs/`**: `DialogHost` renders Settings, About, Usage and New session; the pickers open
  from the view that needs them. `DialogState` gives an open dialog a history entry, so
  Android's back button closes it. What Usage shows (figures, names, order, verdicts) is decided by
  `@mystravil/omp-usage`: the agent sends its facts, `core/machine-usage.ts` merges the machines'
  accounts, and the dialog draws `viewUsage`.
- **`ui/notices/`**: `NoticeDock` shows one transient notice and the push offer.
- **Build.** `bun run build` in `apps/web` runs Vite for the app, then `Bun.build` for `sw.js`, so
  the worker shares no chunk with the app. The worker's cache name holds the git commit, so commit
  before you deploy. `version.json` is written last; the server watches it and tells open apps
  about a new build (`webBuild`). `--preview` builds for `/preview/`, without a service worker.
- **Tests.** `bun test` compiles `.svelte` files through `test/svelte-preload.ts` and mounts
  components under happy-dom.

## How a request flows

- **Connect and list sessions.** The phone attaches to each machine and says a sealed hello. The
  agent's ack makes it send `sync`, which the agent answers with a replay to that device:
  `replayStart`, the session list, each session's newest rows (at most 100, about 64 KB), latest
  state, open questions and waits, then `replayEnd`. A session's rows sit between `transcriptWindow`
  `start` and `end`: the host states their order, and the phone applies them whole. The phone then drops questions and waits the
  replay did not repeat. Older rows come on request (`transcriptFetch`). `replayStart` names the
  agent's `build`: the last commit that touched its code, from `release.json`, else from git.
- **View a transcript.** `msg`, `tool` and `state` frames come from the bridge, or from the agent's
  Collab translator. The phone's pure reducer turns them into text, tool cards and a footer. The
  agent keeps transcripts in memory only. After a restart the bridge sends its recent rows again,
  or the Collab room sends a new snapshot. A `/clear` or a rewind at the desk goes out as
  `transcriptCleared` or `transcriptRewound`, and the phone drops those rows.
- **Send a control.** The phone sends a control at once only over a link it knows is live. Else it
  holds the frame unsealed and seals it after the next ack. The agent answers each `clientId` with
  a `controlAck` and acts on one id once, so the phone can send an unacked frame again. A frame
  expires after 60 s, a Stop after 10 s. The ack says the agent handled the frame, not that omp ran
  it. When the agent learns that a control failed, or finds no session for it, the phone also gets a
  `controlError`.
- **Send a prompt.** Every prompt reaches omp through the bridge, in both modes. The agent matches
  omp's user message to the phone's `clientId`, which confirms the bubble. The bridge keeps its
  own record of the prompts omp was handed and reports it after each hello (`promptsHeld`), so an
  agent restart loses or doubles none. If omp drops a prompt or goes away before it takes it in,
  the bubble says "not delivered" and offers Resend.
- **Start a session.** `spawnSession` checks the folder, model, thinking level and resume id, then
  opens omp in the OS terminal or in VS Code (`openIn`, else `agent.spawnIn`). VS Code goes through
  launch-request files that the
  [omp-manager](https://github.com/MYSTRAVIL/vscode-omp-manager#readme) extension claims, and falls
  back to the terminal. `OMP_REMOTE_SPAWN_ID` ties the new session to the phone's request. A `start`
  in plan or goal mode waits in the agent until the session's bridge connects.
- **Answer a question or an approval.** With Collab, omp asks the room and the agent translates.
  On the IPC feed the bridge races omp's `ask` and relays its tool approvals. A plan review comes
  from the bridge in both modes: in a Collab session the agent relays the question and hands its
  answer back to the bridge, not to the room. The first answer wins, at the desk or on a device.
  An approval shows omp's own labels; the reply carries allow or deny and the picked label. One
  that only the desk can answer arrives as an attention.
- **Get a push.** When a session waits, the agent decides whether to push; it holds the push while
  you use the PC (known on Windows only). It seals one notice per trusted device (title, project,
  reason, detail) with that device's notify key. The server cannot read it. It encrypts the sealed
  notice again for the push service (`push-encrypt.ts`) and sends it only to that device's
  subscriptions. The service worker opens it. A settled wait sends a sealed clear the same way.
- **Modes, commands, names and jobs.** The bridge reports the session's `modes`, `commands` and
  `jobs`. The phone sends `setMode`, `renameSession` and `cancelJob` as controls. A command is a
  prompt with a `command` field: the bridge expands skills and markdown commands as omp would. An
  extension cannot run omp's built-in slash commands, so the phone does not list them.
- **Subagents and todos.** Collab only. The translator sends an `agents` list and the read-only
  `todos`. The phone fetches one subagent's transcript with `agentTranscriptFetch` and writes to it
  with the control `agentChat`; omp answers a chat only when it fails.
- **Open and annotate an embed.** A reply can embed local files with `<iframe>` (`parseLocalEmbed`).
  The phone fetches one on a tap, window by window (`embedFetch`); the agent sends only what the
  kept message embeds. Videos go as small copies, so each answer names the original's path, size,
  frame rate and where the copy starts (`EmbedOriginal`). Notes and picks stay on the phone
  (`core/embed-notes.ts`) and become lines of the next prompt's text: the host sees no new frame.
- **Attach a file.** Models take text and images only. The bridge saves any other file under the
  host's temp folder and ends the prompt with a note that names the path. Limits: 8 MiB for an
  image, 256 MiB for a video, 32 MiB for anything else.
- **Stay signed in.** A sign-in is an HMAC session token (by default 1 h, or 30 days if remembered).
  The app sends it as a WebSocket subprotocol, never in a URL, and renews it at half its life. The
  server closes a signed-out socket with 4401. After failed dials the app asks `GET /auth/session`,
  since a browser cannot see why a dial was refused. The app and the agent both ping every 30 s
  and redial when nothing answers within 10 s.

## Capability gates

Agents, bridges and web apps can differ in version, so each says what it supports and the phone
offers only that. A new frame or field that an older peer cannot take needs a gate.

- **`SessionMeta.controls`** is what the session's connected bridge listed in its hello:
  `closeSession`, `setMode`, `renameSession`, `files`, `commands`, `longCommands`,
  `interactionReply`, `serviceTier`, and `cancelJob` and `rewind` when omp has the calls (19.3
  and 19.4.3 or newer). The agent refuses a gated control or command the bridge did not list with
  a `controlError` that says what to do. Only the phone checks `files`. The agent relays a Collab
  bridge's own question only when the bridge lists `interactionReply`: an older one ignores the
  answer.
- **`replayStart.features`** is what the agent itself supports: `spawnStart`, `agents`, `todos`,
  `agentChat`, `rewind`, `windows`, `embeds`, `embedNotes`. `controlAcks` and `spawnTargets` sit beside it.
- **`promptControlReady.accepts`** is what the agent takes from a Collab bridge beyond the original
  frames: `branchLeaf` (where the session's active branch ends) and `deskWait` (omp waits in a
  dialog only the desk shows). The agent folds the second into the session's `state`.

## Invariants (enforced; do not fight)

- **Content-blind server.** Of session traffic it reads only the clear `route` and clear controls.
  It never parses, logs or stores session plaintext, and never holds session or room keys.
- **Machines dial out.** The server is the only network-facing listener. The agent listens on
  loopback only. The phone path needs no VPN.
- **One frame contract.** `@omp-remote/protocol` defines every frame; no package redefines one.
  Every inbound frame is Zod-parsed, never cast.
- **Bridge failures are contained.** They never crash the OMP session.
- **Cross-platform.** Windows named pipes and Unix sockets both work.
- **Vetted crypto only.** libsodium, the runtime's own crypto (WebCrypto, `node:crypto`,
  `Bun.password`), `@noble/hashes` and `@simplewebauthn/*`. No substitutes.
