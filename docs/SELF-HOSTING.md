# Self-hosting guide

omp-remote runs on a machine you own. By default one home machine runs everything,
and your phone reaches it over your LAN, Tailscale or WireGuard on plain HTTP. You
need no domain, no certificate and no VPS. HTTPS and a public server are optional.

## How it fits together

- **Server.** It signs you in, serves the phone app and routes sealed frames
  between the phone and your machines. It cannot read them: the encryption keys
  live on the phone and on each machine.
- **Agent.** One runs on every machine with OMP sessions. It dials out to the
  server. The bridge extension loads into every `omp` session and talks to the
  agent over a local pipe or socket.
- **Phone.** The phone app runs in your browser. It holds your end-to-end keys.

One program, `omp-remote`, runs the server, the agent or both. One file,
`~/.omp-remote/config.json`, says which.

## Requirements

- [Bun](https://bun.sh) 1.4 or later.
- [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`) 18.1.20 or later, with a
  model configured. `omp-remote doctor` checks it. Some features need newer omp:
  18.10.3 to resume a session that crashed mid-turn, 18.14.1 to not fork a session
  that is still open at the desk.
- A phone that can reach the host machine: the same Wi-Fi, or a Tailscale or
  WireGuard tunnel.

## Local network setup

This is the default. It uses plain HTTP on port 8788.

1. Install the CLI:

   ```bash
   git clone https://github.com/MYSTRAVIL/omp-remote.git
   cd omp-remote
   bun install
   bun run --cwd apps/web build
   cd apps/cli && bun link && cd ../..
   ```

   The web build is the phone app the server hands out. `bun link` puts
   `omp-remote` on your PATH. If it does not, run
   `bun --no-env-file apps/cli/src/main.ts <command>` from the repo root instead.

2. Run `omp-remote init`. Pick **this machine hosts**, then give the machine a
   name. Choose a password of at least 12 characters.

3. Run `omp-remote run`. It prints the addresses your phone can use, such as
   `http://192.168.1.20:8788` or a Tailscale `http://100.x.y.z:8788`. It also
   prints a pairing code and a QR code.

4. On your phone, scan the QR code. It opens the app with the pairing code filled
   in. Sign in with your password, then tap **Pair** when the app asks "Pair a
   new machine from this link?". Check that the verification code on the phone
   matches the one in the terminal, then tap **Codes match**. The machine
   appears, with no sessions until step 5 installs the omp bridge. Nothing is
   paired until you tap **Codes match**; if you cancel, `run` shows a fresh code.

5. Stop `run` with Ctrl+C. Run `omp-remote install`. It builds a release of the
   checkout's last commit in `~/.omp-remote/releases/<commit>`, starts
   `omp-remote run` from that release at login and installs the release's bridge
   into `~/.omp/agent/extensions/`. New `omp` sessions now show up on your phone.
   Edits in the checkout never reach the service until you install again.
   Commit or stash them first: `install` refuses a checkout with uncommitted
   changes, and `install --force` installs the last commit without them.

On Windows, allow Bun through Windows Defender Firewall for private networks when
Windows asks. If you dismissed the prompt, the phone cannot connect: open Windows
Security, Firewall & network protection, Allow an app through firewall, and allow
`bun.exe` on Private networks (or allow TCP port 8788). `omp-remote run` repeats
this hint under the addresses it prints.

On Linux, run `loginctl enable-linger $USER` once after `omp-remote install`.
Without it the service stops when you log out and does not start at boot. New
sessions started from the phone open `x-terminal-emulator` on the host, so that
needs a graphical session; a headless host can still drive sessions you start
yourself.

### What plain HTTP turns off

Browsers keep some features for secure (HTTPS) pages. On plain HTTP you lose:

- the service worker, so no offline shell and no real "Add to Home Screen" install;
- push notifications;
- passkeys.

Everything else works: the session list, live transcripts, prompts, interrupts,
new sessions and image uploads. Settings > Account shows a notice while you are on HTTP.

### Is plain HTTP safe?

Mostly, and a tunnel closes the gap.

Your transcripts and commands are end-to-end encrypted between the phone and each
machine. The keys never leave those devices. Someone who sniffs your password or
session token can sign in to the server, but the server only sees metadata. They
cannot read sessions or send commands.

The remaining risk is an active attacker on your LAN. They could rewrite the app's
JavaScript as it loads and steal keys from the phone. Tailscale and WireGuard
encrypt the whole connection, which removes that risk. On a shared or untrusted
network, use a tunnel or HTTPS.

## Add another machine

On the new machine, install the CLI as in step 1. It does not need the web build.
Then run:

```bash
omp-remote join http://192.168.1.20:8788
```

Use the address of your host machine. `join` asks for a machine name. It prints a
pairing code and a QR code. Scan the QR code with your phone. Or open Settings >
Machines and type the pairing code under "Pair a machine". The terminal then shows a
verification code. Tap **Codes match** on the phone when the codes match: only
then does the server add the machine. Then run `omp-remote install` on the new
machine.

Each machine gets its own token. To remove a machine, open Settings > Account, find it
there and tap Revoke. Its token stops working at once.

## Pair another device

Each machine serves every device you pair with it: a phone, a tablet, a desktop
browser. Run `omp-remote pair` on a machine to add one. It prints a code and a QR
code, like `join`. Once you confirm, the device is added, and the running agent
picks it up within a few seconds. You do not restart anything. Pair the device on
each machine it should reach.

`omp-remote devices` lists the devices a machine serves, oldest first. Each line
starts with the device's tag, the same tag the app shows in Settings > Machines, and says
when it was paired. `omp-remote devices remove <tag>` removes one; the start of
the tag is enough when it is unique. The agent stops serving that device within
a few seconds, and the device shows "no longer paired" for that machine.

## Upgrading

```bash
cd omp-remote
git pull
bun install
omp-remote install
```

`omp-remote install` builds a release of the new commit (a `git worktree` in
`~/.omp-remote/releases/<commit>` with its own `bun install`, bridge and, on the
host, web app) while the old service keeps running. It then stops the service,
switches it and the bridge to the release, starts it, and waits up to 90 seconds
for the new agent to report itself connected to the server and for
`omp-remote doctor` to pass. If that never happens, it puts the old service,
release and bridge back, starts them again, and says why. It keeps the release
before the new one and the three newest, and deletes older ones. It does not
change your config or secrets. Then:

- Over HTTPS there is nothing to do on the phone: an open app reconnects to the
  new server, learns of the new build and loads it. An app older than that
  announcement needs closing and reopening once. On plain HTTP, which has no
  service worker, reload the page.
- Restart `omp` sessions that were already open: they keep the bridge they started
  with. Until then the phone may not show new features for them.
- Run `omp-remote doctor`. It warns when the installed bridge or the running
  agent is older than the checkout.
- If you run `omp-remote run` in a terminal instead of the service, stop it, pull,
  and start it again. `run` runs the checkout itself and rebuilds a stale web app.

Upgrade every machine, not only the host: an older agent can reject frames a newer
phone app sends. Settings > About shows each machine's build and says when it
differs from the agent build the app goes with; commits that change only the docs
or the web app do not count.

## Change the password

Run `omp-remote passwd` on the host machine. Every password session signs out.

## Configuration

`omp-remote init` writes `~/.omp-remote/config.json`. Set `OMP_REMOTE_STATE_DIR`
to use another directory. A host machine's file looks like this:

```json
{
  "version": 1,
  "machineId": "desk",
  "server": {
    "listen": { "host": "0.0.0.0", "port": 8788 },
    "sessionTtlSec": 3600,
    "rememberTtlSec": 2592000,
    "collabRelay": false,
    "pushSubject": "mailto:omp-remote@localhost"
  },
  "agent": {
    "serverUrl": "http://127.0.0.1:8788",
    "collab": false,
    "ompBin": "omp",
    "spawnIn": "terminal"
  }
}
```

A `server` section runs the server. An `agent` section runs the agent. A machine
added with `join` has only an `agent` section.

| Field | Default | Meaning |
|---|---|---|
| `machineId` | host name | The machine's name on your phone. |
| `server.listen.host` | `0.0.0.0` | Address the server listens on. Use `127.0.0.1` behind a proxy. |
| `server.listen.port` | `8788` | Port the server listens on. |
| `server.publicUrl` | unset | Your HTTPS address. Setting it turns on passkeys. It must start with `https://`. |
| `server.webRoot` | `apps/web/dist` | Directory with the built phone app. The server tells open apps the build its `version.json` names, and tells them again when a rebuild or a symlink flip changes it. If another web server serves the app, point this at the same directory. |
| `server.sessionTtlSec` | `3600` | Sign-in lifetime in seconds. The app renews it once less than half is left, so a sign-in you keep using does not lapse. |
| `server.rememberTtlSec` | `2592000` | Sign-in lifetime with "Keep me signed in" (30 days), renewed the same way. |
| `server.collabRelay` | `false` | Serve the OMP `/collab` relay on the server. New setups do not need it. See [Collab](#collab). |
| `server.pushSubject` | `mailto:omp-remote@localhost` | Contact address sent with push notifications. |
| `server.trustProxy` | `false` | Trust the `X-Real-IP` header of a loopback reverse proxy for per-client limits. See Caddy below. |
| `agent.serverUrl` | none | Server address the agent dials. `http`, `https`, `ws` and `wss` all work. |
| `agent.phoneId` | none | Deprecated. The agent serves every paired device. On start it removes this key, and trims `pairing.json` to the one phone the old rule served. |
| `agent.collab` | `false` | Bridge OMP `/collab` sessions. The agent serves the Collab relay itself on loopback. |
| `agent.collabRelayPort` | `4317` | Loopback port of the agent's Collab relay (`127.0.0.1`). |
| `agent.ompBin` | `omp` | Path to the `omp` executable. Sessions the phone starts in the terminal run it. In VS Code, omp-manager runs the omp its `omp.executable` setting names. |
| `agent.spawnIn` | `terminal` | Where sessions started from the phone open, unless the phone picks: `terminal` or `vscode`. See [Open new sessions in VS Code](#open-new-sessions-in-vs-code). |
| `agent.hidePrompts` | `[]` | Regular expressions. A past session whose first prompt matches one is left out of Past sessions on the phone, also when it has a title. The prompt is matched on one line, at most 120 characters. A running session still shows in the session list. An entry that is not a regular expression is skipped. Use it for sessions a script starts with the same prompt each time, for example `["^Nightly check: "]`. |
| `agent.devClient` | off | Local development client socket. Leave it unset. |

Secrets live beside `config.json`, readable only by you: `session-secret`,
`password.json`, `credentials.json` (passkeys), `machines.json` (machine tokens,
hashed), `agent-token`, `vapid.json`, the push subscriptions and `pairing.json`.
Do not copy them between machines.

Restart omp-remote after you edit `config.json`. If it runs in a terminal, stop it
with Ctrl+C and start it again. If you installed it, run `omp-remote install`
again. That stops the running copy and starts a fresh one. On Linux,
`systemctl --user restart omp-remote` also works.

### Open new sessions in VS Code

Sessions you start from the phone open in the system terminal: Windows Terminal
on Windows, Terminal on macOS, `x-terminal-emulator` on Linux. To open them in
VS Code instead:

1. Install the [omp-manager](https://github.com/MYSTRAVIL/vscode-omp-manager#readme)
   VS Code extension, version 0.4.0 or later, and open a VS Code window once.
   The window registers the extension's launch handler in omp's agent directory
   (`~/.omp/agent`, or `PI_CODING_AGENT_DIR`).
2. Set `agent.spawnIn` to `"vscode"` and restart omp-remote.

A new session then opens in the VS Code window that has its project folder
open, or else in a new window on that folder. Only local windows take part, not
remote ones (SSH, WSL, containers). If no window takes the session within about
40 seconds, it opens in the terminal instead, and the agent's log says why
(`session_spawned` with `route` and `fallback`). While the extension is
registered, the phone can also pick Terminal or VS Code for a single session.
`omp-remote doctor` warns when `agent.spawnIn` is `vscode` and the extension has
not registered.

## Optional HTTPS

HTTPS turns on install, push notifications and passkeys. The server itself always
speaks plain HTTP. Put something in front of it that handles TLS, then tell the
server its HTTPS address:

1. Set `server.publicUrl` in `config.json` to the HTTPS address, for example
   `"https://desk.example.com"`.
2. Restart omp-remote.
3. Open the HTTPS address on your phone and sign in with your password.
4. Open Settings > Account and tap "Add a passkey".

Passkeys are tied to the host name in `publicUrl`. If you change the host name,
add your passkeys again.

### Tailscale

This is the simplest option. Turn on MagicDNS and HTTPS certificates in the
Tailscale admin console. Then run this on the host machine:

```bash
tailscale serve --bg --https=443 http://127.0.0.1:8788
```

Set `server.publicUrl` to the machine's tailnet address, such as
`https://desk.tail1234.ts.net`, set `server.listen.host` to `127.0.0.1` so plain
HTTP is not also open on your LAN, and restart omp-remote. Your phone needs
Tailscale too. Leave `server.trustProxy` off: `tailscale serve` passes along an
`X-Real-IP` header that the server must not trust.

### Caddy with a DNS challenge

Use this if you own a domain. Point a DNS record such as `desk.example.com` at the
host's LAN or tailnet address. Caddy gets a certificate through your DNS
provider's API, so no port needs to be open to the internet. Build Caddy with your
provider's module (for example `xcaddy build --with github.com/caddy-dns/cloudflare`)
and use:

```caddy
desk.example.com {
    tls {
        dns cloudflare {env.CLOUDFLARE_API_TOKEN}
    }
    reverse_proxy 127.0.0.1:8788 {
        header_up X-Real-IP {remote_host}
    }
}
```

Set `server.listen.host` to `127.0.0.1` so only Caddy reaches the server. The
`header_up` line makes Caddy send the real client address instead of passing on
whatever the client sent. With it in place, set `server.trustProxy` to `true` so
the password rate limit tracks each client separately. Without `trustProxy`,
all sign-in attempts through the proxy share one limit.

### mkcert

[mkcert](https://github.com/FiloSottile/mkcert) makes a local certificate
authority. It needs the most manual work:

1. Run `mkcert -install`, then `mkcert desk.lan` for a name your phone can
   resolve, such as a DNS entry on your router.
2. Install the mkcert root certificate on your phone and mark it as trusted.
   `mkcert -CAROOT` shows where it is.
3. Serve the certificate with a proxy, such as Caddy with
   `tls desk.lan.pem desk.lan-key.pem` and `reverse_proxy 127.0.0.1:8788`. Add
   `header_up X-Real-IP {remote_host}` and set `server.trustProxy`, as above.

Passkeys do not work with a bare IP address. Use a host name.

### Password and passkeys

Password and passkeys work side by side. Password sign-in stays on until you turn
it off. To turn it off, sign in with a passkey and use the toggle in Settings > Account. You
need at least one passkey, and you confirm with it. You can turn password sign-in
back on from any session.

On the server machine, with the server stopped, `omp-remote passwd
--disable-password-sign-in` turns it off too; it refuses when no passkey is
registered. `omp-remote passwd --enable-password-sign-in` sets a new password and
turns it back on, the way in when you lost your passkey.

## Public server

You can also run the server on a VPS, so your machines and phone reach it from
anywhere without a tunnel. It is the same program with only the `server` section
and an HTTPS `publicUrl`, behind a TLS proxy:

```bash
omp-remote init --role server --public-url https://omp.example.com
```

Each machine then runs `omp-remote join https://omp.example.com`. See
[`docs/omp-remote/PUBLIC-SERVER.md`](omp-remote/PUBLIC-SERVER.md) for the proxy
setup and the service unit.

## Collab

Collab lets omp host each session as a room on a relay, and the agent joins it.
The phone then shows the full transcript. With `agent.collab` on, the agent
serves the relay itself on `127.0.0.1:<agent.collabRelayPort>` (default 4317).
Only local processes can reach it. It is content-blind: it routes sealed frames
and never decrypts them.

Setup has three parts:

1. On every machine with omp sessions, set `agent.collab` to `true`, then run
   `omp-remote install`. Install sets `OMP_REMOTE_MODE=collab` for the service
   and points omp's `collab.relayUrl` at `ws://127.0.0.1:<port>` with
   `omp config set`. omp accepts a plain `ws://` relay only for `localhost`,
   which is why this works without TLS.
2. In omp's environment, set `OMP_REMOTE_MODE=collab`. The bridge reads the
   variable when omp starts, not `config.json`. Set it where you start omp: your
   shell profile, or a user environment variable on Windows.
3. In omp's settings (`/settings`, Collab), set `collab.autoStart` to `control`
   so every session hosts a room the phone can prompt (`view` makes them
   read-only).

Why a loopback relay: Collab traffic never leaves the machine. omp's send queue
drains at loopback speed, so a chatty background job no longer ends the room
with "collab send backlog exceeded its limit". Rooms survive internet drops and
aggregator restarts. The VPS carries only the sealed phone frames.

The tradeoffs:

- Rooms live in the agent process. An agent restart (deploy, crash, reboot)
  drops every room. omp reconnects on its own, retrying with 1 to 30 second
  backoff, and each open omp TUI shows a dim reconnecting line.
- An omp session started while the agent is down retries sharing, with backoff
  up to 60 seconds.
- omp's own `/collab` share links point at 127.0.0.1, so they work only on that
  machine.

The relay keeps the host-liveness rule. When a second host dials a room, the
relay pings the current host and refuses the newcomer (4009) if the host answers
within 3 seconds. A host that stays silent that long loses the room to the
newcomer. That is how omp gets its room back when its old socket stopped
answering. omp keeps only the origin of `collab.relayUrl` and cannot send a
secret, so a join carries only the room id. See the Collab entry in
[`SECURITY.md`](../SECURITY.md).

`server.collabRelay` still exists. The aggregator can serve `/r/<roomId>` for
omp sessions already open with the old `collab.relayUrl` (until they restart)
and for older agents. New setups do not need it. A relay on another machine
needs HTTPS (`wss://`, see [Optional HTTPS](#optional-https)).

Run `omp-remote install` again after you change `agent.collab`. Without
`OMP_REMOTE_MODE=collab` in the omp you start yourself, those sessions run the
older bridge-only mode and do not match the agent. `omp-remote doctor` checks
that omp's `collab.relayUrl` points at the agent's relay and that the relay
answers.

## Troubleshooting

Run `omp-remote doctor`. It checks each part in order and prints one line per
check: `ok`, `WARN` (it works, but something is off), `skip` (not checked because
something it needs failed), or `FAIL` with the reason and a fix. It exits with
code 1 if any check fails.

It checks the config, the secret file permissions, the server port, the sign-in
endpoint, the public URL (it must answer through your proxy), `omp` and its
version, this machine's token, the paired devices, the bridge (it warns when the
installed bridge differs from the checkout's), the host-agent of this state dir,
whether the agent is connected to the server, the agent's build (it warns when
the agent code in the checkout moved on since the running release), whether the
service is installed and which release it runs, and the built phone app. The
running agent keeps its state in `~/.omp-remote/agent-status.json` (process,
build, link to the server and since when); doctor reads that, and the service
log only for an agent from before the file existed. Right after `init` it prints
one warning, "first run", that says to run `omp-remote run`, instead of a
failure for every check that needs the first run or `install`, and exits 0.

Logs from the installed service go to `~/.omp-remote/omp-remote.log` on Windows.
On Linux, read them with `journalctl --user -u omp-remote`. An `omp-remote run`
in a terminal writes the agent's log to `~/.omp-remote/foreground.log` and shows
only its warnings. When the agent cannot start, its log line `agent_start_failed`
carries the error (`detail`), with tokens and keys cut out.

Common problems:

- **The phone cannot load the page.** Check the firewall on the host machine for
  port 8788. Check that the phone is on the same network or tunnel.
- **No passkey button.** The page is on plain HTTP, or `server.publicUrl` is unset.
  See [Optional HTTPS](#optional-https).
- **"Too many attempts."** Wrong passwords slow down sign-in for your address.
  Wait the time shown.
- **A machine stays offline after you revoked it.** Run `omp-remote pair` on that
  machine. It issues a new token and pairs a device. Do not use `join --force`
  there: `join` writes an agent-only config, so a machine that also hosts the
  server would lose its `server` section (join now refuses that case).
- **`run` says the port is in use, or "another host-agent already runs".** The
  installed service is probably running. `omp-remote uninstall` stops it, then
  `omp-remote run` works. `omp-remote install` restarts the service instead.
- **`install` says the checkout has uncommitted changes.** The service runs a
  release of the last commit, so it would not have them. Commit or stash them,
  or run `omp-remote install --force` to install the last commit as it is.
- **`install` says the new release did not become healthy.** The new agent did
  not report itself connected to the server within 90 seconds, or doctor failed.
  The previous release runs again. The message says what was wrong; run
  `omp-remote doctor` and read the log for the rest.
- **Windows: the agent stops at once with `ipc-path-invalid`.**
  `OMP_REMOTE_IPC_PATH` must name a local named pipe, such as
  `\\.\pipe\omp-remote-agent`.
- **`join` or `pair` says it cannot connect.** The server is not running there, the
  address is wrong (include `http://`), or a firewall blocks the port. Start
  `omp-remote run` on the server and check the address from the phone.
- **The config is refused with "unknown key".** `config.json` is checked for
  typos: the message names the key and the one it probably meant, for example
  `server.publicURL: unknown key, did you mean "publicUrl"?`.
- **Linux: `omp` works in your shell but not from the service.** The unit gets a
  `PATH` with the directories where `omp-remote install` found bun and `omp`. If
  you move either, run `omp-remote install` again.

## Uninstall

`omp-remote uninstall` stops the service, removes the login entry, the releases in
`~/.omp-remote/releases` and the omp bridge from `~/.omp/agent/extensions/`.
Sessions that are open keep the bridge until you restart them. Config, secrets and
logs stay in `~/.omp-remote`, so `omp-remote install` brings it back. To remove
omp-remote completely, also delete `~/.omp-remote`, revoke the machine in Settings
(Account, Revoke) and, on Windows, remove the firewall rule you allowed for Bun.

## Threat model

The server routes sealed frames and never holds session keys. It cannot read
transcripts or forge commands. But the server also serves the phone app. A
compromised server could ship a malicious app that reads the keys on your phone.
Run the server on hardware you control, or trust whoever runs it.
