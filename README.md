<p align="center">
  <img src="apps/web/public/icon.svg" alt="omp-remote logo" width="96" height="96">
</p>

<h1 align="center">omp-remote</h1>

<p align="center">
  Control your <a href="https://github.com/can1357/oh-my-pi">Oh My Pi</a> (omp) coding-agent sessions from your phone.
</p>

<p align="center">
  <a href="https://github.com/MYSTRAVIL/omp-remote/actions/workflows/ci.yml"><img src="https://github.com/MYSTRAVIL/omp-remote/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/MYSTRAVIL/omp-remote/releases"><img src="https://img.shields.io/github/v/release/MYSTRAVIL/omp-remote" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/MYSTRAVIL/omp-remote" alt="MIT license"></a>
</p>

<p align="center">
  <img src="docs/screenshots/phone-sessions.png" alt="The session list on a phone: sessions grouped by machine and project, showing which are working, waiting on you or finished" width="260">
  <img src="docs/screenshots/phone-conversation.png" alt="An open session on a phone: the reply, tool cards for a file read, an edit and a test run, and the composer" width="260">
  <img src="docs/screenshots/phone-question.png" alt="omp asks which store the rate limiter should use; the phone shows the options and an answer field" width="260">
</p>

omp-remote shows every omp session on every machine you pair, grouped by machine
and project. You can follow a session live, prompt it, answer its questions and
start new sessions, from your phone or any browser.

It runs on your own machine. Your phone reaches it over your home network,
Tailscale or WireGuard. No domain, certificate or VPS is needed. Transcripts and
commands are end-to-end encrypted between the phone and each machine; the server
in the middle routes them and cannot read them.

<p align="center">
  <img src="docs/media/phone-flow.gif" alt="On an Android phone: a notification says a session needs approval, a tap on it opens the session, Approve Once lets omp run the command, and the session goes on" width="300">
</p>

## What you can do

- **See every session at a glance.** Sessions on all your machines, grouped by
  project, with the ones working, waiting on you and finished marked apart.
- **Follow the conversation live.** Markdown replies, the model's thinking, tool
  cards with diffs and full output, search, and subagent transcripts.
- **Open what a reply shows.** Pictures, diagrams and math are drawn. A tap opens
  a video, a sound, an HTML page or an A/B comparison from the machine.
- **Prompt, steer and stop.** Send a prompt, steer the running turn or queue
  behind it, interrupt, and attach photos, videos or files. Stop one background
  job without stopping the turn.
- **Answer from the phone.** omp's questions, forms, tool approvals and plan
  reviews show on the phone with the same choices as at the desk.
- **Start and continue sessions.** Start a new session in any project, in a
  terminal or in VS Code, or continue a past one.
- **Change how a session runs.** Switch the model and effort, plan and goal
  mode, compact, and run skills and prompt commands.
- **Get notified.** A push when a session needs you or finishes, held while you
  are at the desk.
- **Use several devices.** Pair a phone, a tablet and a desktop browser with
  each machine. On a wide screen the session list and the conversation sit side
  by side.

<p align="center">
  <img src="docs/screenshots/desktop.png" alt="omp-remote in a desktop browser: the session list beside an open conversation">
</p>

## Quick start

omp-remote runs on Windows and Linux. macOS is not supported yet: `omp-remote
install`, which puts the omp bridge into omp, refuses it.

You need [Bun](https://bun.sh) 1.4 or later and `omp` 18.1.20 or later with a model
configured. `omp-remote doctor` checks the version. Some features need a newer
omp: 18.10.3 for resuming a session that crashed mid-turn, 18.14.1 for not forking
a session that is still open at the desk.
Each [release](https://github.com/MYSTRAVIL/omp-remote/releases) names the omp
version it was tested with.

1. Install Bun.
2. Clone this repository and install:

   ```bash
   git clone https://github.com/MYSTRAVIL/omp-remote.git
   cd omp-remote
   bun install
   bun run --cwd apps/web build
   ```

3. Put the CLI on your PATH:

   ```bash
   cd apps/cli && bun link && cd ../..
   ```

   If `omp-remote` is still not found, run `bun --no-env-file apps/cli/src/main.ts <command>`
   from the repo root instead (`bun run omp-remote <command>` works too, but adds
   a `script exited with code 1` line to every error).

4. Run `omp-remote init`. Pick **this machine hosts**, name the machine and set
   a password of at least 12 characters.
5. Run `omp-remote run`. It prints the address to open and a QR code. On
   Windows, allow Bun through Windows Defender Firewall (Private networks) when the
   prompt appears. If you dismissed it, the phone cannot open the page: allow
   it under Windows Security, Firewall, Allow an app.
6. Scan the QR code with your phone and sign in with your password. The app
   asks "Pair a new machine from this link?": tap **Pair**.
7. Check that the verification code on the phone matches the one in the
   terminal, then tap **Codes match**. The phone is now paired with this
   machine. Its session list stays empty until step 8 installs the omp bridge.
8. Stop `run` with Ctrl+C and run `omp-remote install`. omp-remote now starts at
   login, and every `omp` session you start from now on shows up on your phone.

The address is plain HTTP, such as `http://192.168.1.20:8788`. On HTTP the browser
turns off install, push notifications and passkeys. See
[Optional HTTPS](docs/SELF-HOSTING.md#optional-https) to turn them on.

On Linux, also run `loginctl enable-linger $USER` once. Without it the service
stops when you log out and does not start at boot. Starting a session from the
phone opens a terminal on the host (`x-terminal-emulator`), so that needs a
desktop session. Driving sessions you started yourself works on a headless host.

Using Collab (`agent.collab`)? It needs more than the config: see
[Collab](docs/SELF-HOSTING.md#collab).

## Add another machine

Install the CLI on the other machine, then run:

```bash
omp-remote join http://192.168.1.20:8788
```

Scan the QR code it prints and confirm on your phone. Then run
`omp-remote install` on that machine.

## Pair another device

Each machine serves **every device you pair with it**: a phone, a tablet, a
desktop browser. `omp-remote pair` shows a new code and QR; once you confirm, that
device is added. The agent picks it up within a few seconds, with no restart.
Pair the device on each machine it should reach.

`omp-remote devices` lists the devices a machine serves, oldest first, each with
the tag the app shows in Settings > Machines. `omp-remote devices remove <tag>` removes one
(the start of the tag is enough when it is unique). The agent stops serving it
within a few seconds, and that device shows "no longer paired" for the machine.

## Commands

| Command | Does |
|---|---|
| `omp-remote init` | Create the config, secrets and password. |
| `omp-remote run` | Start the server and agent in the foreground. |
| `omp-remote join <url>` | Add this machine to an existing server. |
| `omp-remote pair` | Pair another device (phone, tablet, desktop browser) with this machine. |
| `omp-remote devices` | List the devices this machine serves. `omp-remote devices remove <tag>` removes one. |
| `omp-remote passwd` | Change the password. |
| `omp-remote doctor` | Check the setup and print a fix for each problem. |
| `omp-remote install` | Rebuild the web app, install the omp bridge, and start at login. |
| `omp-remote uninstall` | Stop starting at login and remove the omp bridge. Config and secrets stay. |
| `omp-remote --version` | Print the version and, in a checkout, the commit. |

The config lives in `~/.omp-remote/config.json`. A key it does not know (a typo)
is an error that names the key and the one you probably meant.

## Upgrading

```bash
cd omp-remote
git pull
bun install
omp-remote install
```

`omp-remote install` rebuilds the web app, installs the new bridge and restarts
the service. On HTTPS, an open app loads the new build by itself and offers it
with an **Update now** button while you use it. On plain HTTP, reload the app.

`omp` sessions that were already open keep the old bridge until you restart them.
Restart them too. Run `omp-remote doctor` afterwards: it warns when the installed
bridge or the web app is older than the checkout. `CHANGELOG.md` lists what each
release changes.

## How it works

An omp extension, the **bridge**, loads into every `omp` session. It streams
events to a per-machine **agent** and injects prompts from the phone. Each agent
dials out to the **server**. The server signs you in, serves the phone app and
routes sealed frames. It cannot read them.

```mermaid
flowchart LR
  phone["Phone app"] -- "E2E sealed" --> server["Server (content-blind)"]
  agent["Agent (one per machine)"] -- "E2E sealed" --> server
  bridge["Bridge (in each omp session)"] -- "IPC" --> agent
```

Arrows point from the side that opens the connection.

## Docs

| Doc | What |
|---|---|
| [`docs/SELF-HOSTING.md`](docs/SELF-HOSTING.md) | Full setup: local network, config, optional HTTPS, troubleshooting. |
| [`docs/omp-remote/PUBLIC-SERVER.md`](docs/omp-remote/PUBLIC-SERVER.md) | Run the server on a VPS behind a TLS proxy. |
| [`docs/omp-remote/ARCHITECTURE.md`](docs/omp-remote/ARCHITECTURE.md) | Packages, data path and invariants. |
| [`CHANGELOG.md`](CHANGELOG.md) | What changed in each release. |

## Threat model

The server never holds session keys. It cannot read transcripts or forge commands.
It does serve the phone app, though. A compromised server could ship a malicious
app that reads the keys on your phone. Run the server on hardware you control, or
trust whoever runs it. On plain HTTP, an active attacker on your network could do
the same. A Tailscale or WireGuard tunnel removes that risk.

## Develop

```bash
bun install            # install workspace deps
bun test               # run the whole suite
bun run typecheck      # tsc --noEmit across the workspace
bun run lint           # biome check
```

## License

MIT. See [LICENSE](LICENSE).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to build, test, and submit changes. See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.
