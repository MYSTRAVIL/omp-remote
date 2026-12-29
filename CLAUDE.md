# omp-remote: agent guide

Remote control of OMP sessions from a phone. For work across packages, read
`docs/omp-remote/ARCHITECTURE.md` first. Agent memory is in `memory/` and open work in
`docs/todos.md`, when present (not published).

## Rules that decide designs

- Production runs Collab mode: build transcript features in the Collab translator
  (`packages/agent/src/collab/translate.ts`), not only in the bridge.
- This is a published app: no maintainer host, domain or account in code, defaults or designs.
- Work with what the installed omp ships. Never plan an omp change, issue, PR or fork.
- A new frame type breaks older bridges and agents: gate it on a capability.

## Commands

```bash
bun install
bun test                                   # whole suite
bun test packages/<pkg>/                   # one package
bunx tsc -p tsconfig.base.json --noEmit    # typecheck workspace
bunx biome check packages scripts apps          # lint + format check
bunx biome check --write packages scripts apps  # apply safe fixes
(cd apps/web && bunx svelte-check --tsconfig ./tsconfig.json)  # type .svelte files
(cd apps/web && bun run build.ts)          # Vite app + sw.js into apps/web/dist
```

Always run typecheck + tests + biome + svelte-check before committing.

- Bun must be on PATH (`memory/reference_local_toolchain.md` has the machine's location, when present).
- Run long-lived processes (`omp-remote run`) as a supervised process, not in a raw background shell.
- `omp --mode rpc -e <ext>` tests the bridge without a terminal.

## Runtime config and CLI

- One CLI, `apps/cli` (bin `omp-remote`): `init`, `run`, `join <url>`, `pair`, `devices`,
  `passwd`, `doctor`, `install`, `uninstall`. Install with `cd apps/cli && bun link`,
  or run `bun run omp-remote <command>` from the repo root.
- The server and agent read `<stateDir>/config.json` through `@omp-remote/config`
  (`server` and/or `agent` sections). `stateDir` is `OMP_REMOTE_STATE_DIR` or
  `~/.omp-remote`; secrets (`secretPaths`) live beside it, owner-only. The IPC token comes
  only from the state dir's `ipc-token`.
- No configuration through env vars, except these. Point tests at a temp `OMP_REMOTE_STATE_DIR`.

  | Variable | Read by | Meaning |
  |---|---|---|
  | `OMP_REMOTE_STATE_DIR`, `OMP_REMOTE_IPC_PATH` | server, agent, bridge | where the state dir and the IPC endpoint are |
  | `OMP_REMOTE_MODE` | bridge | `collab` selects the Collab bridge; `omp-remote install` sets it when `agent.collab` is on |
  | `OMP_REMOTE_SPAWN_ID` | bridge | set by the agent for a session it spawns |
  | `OMP_REMOTE_SELF_SESSION` | agent | keeps one session out of Collab |

- User docs: `docs/SELF-HOSTING.md` (local network, HTTPS) and
  `docs/omp-remote/PUBLIC-SERVER.md` (VPS).

## Conventions (enforced repo rules — do not fight them)

- Runtime **Bun**; every package `"type": "module"` ESM; TypeScript **strict**.
- **Never** `any` / `as any`. Parse `unknown` with Zod at every trust boundary
  (IPC/network/external input); type guards for in-process narrowing;
  `as unknown as T` with a one-line reason only at a library boundary.
- Prefer **`Promise.withResolvers()`** over `new Promise((resolve, reject) =>)`.
- **No wall-clock timers in tests** (`setTimeout`/`Bun.sleep`) — await the real
  condition (an event, a promise, a snapshot) instead.
- No assignment-in-expression; no redundant `clearTimeout`/`clearInterval`
  guards; name concrete types instead of `ReturnType<typeof fn>`.
- `Map`/`Set` for dynamic runtime collections; `Record` for static lookup tables.
- Don't inline-wrap trivial one-expression functions unless the name is a real
  exported contract.
- Every inbound frame is **Zod-parsed**, never cast.
- Cross-platform: must run on **Windows** (named pipes) and **Unix** (sockets).
- `apps/web/src/core/omp-orbs/` is a copy that decides a session's state and its orb,
  shared with llm-fleet-wallpaper. Never edit it here.
- **Web UI is Svelte 5 on Hardpoint** (`@mystravil/hardpoint` from npm, never
  `file:`/`link:`). No `{@html}`. No literal `style="…"` attribute in markup: the
  production CSP (`style-src 'self'`) blocks it; use classes, `style:` or `style={…}`.

## Architecture invariants

- The **aggregator is content-blind**: it routes opaque sealed bytes and
  never holds room/session keys or plaintext. Confidentiality + control
  integrity live in the phone↔host-agent E2E channel. This holds on plain HTTP
  too: the local default serves over HTTP, and the E2E layer is unchanged.
- Agents dial **out** to the aggregator; each authenticates with its own
  per-machine token. The aggregator is the only network-facing listener; the agent
  listens only on loopback (the Collab relay and the opt-in dev client). No VPN is
  required on the phone path.
- The **bridge** is the single conduit for both adopted and spawned sessions;
  bridge failures must never crash the OMP session.
- The shared **frame contract** is `@omp-remote/protocol` — change it there,
  never redefine frames per package.

## Workflow

- TDD: failing test → minimal code → green → commit. Frequent, scoped commits.
- `origin` is the private source repo: commit and push there, maintainer paths included
  (`memory/`, `handoffs/`, `overnight/`, `docs/superpowers/` when present). `github` is the public
  repo: never push `master` or a working branch to it. Only the `public` branch (worktree
  `../omp-remote-public`) goes there, as a snapshot without those paths. Keep it current (user,
  2026-12-06): after pushing product changes to `origin`, sync the `public` worktree, gate it and
  push it to `github`. A tagged release still waits for the user. The steps are in
  `memory/reference_public_release.md` when present.
