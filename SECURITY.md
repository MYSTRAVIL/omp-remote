# Security

## Reporting a vulnerability

Use GitHub's private vulnerability reporting. Open the repository on GitHub, go
to the **Security** tab, and click **Report a vulnerability**. This opens a
private advisory visible only to maintainers. Do not open a public issue for
security findings.

## Scope

In scope: the aggregator, host-agent, bridge extension, phone PWA, and the
crypto/pairing code. Out of scope: the Bun runtime, the OMP core, third-party
dependencies (file those with the upstream project), and infrastructure outside
this repository.

## Threat model summary

The aggregator routes sealed frames and never holds session keys. It cannot read
transcripts or forge commands through the relay. However, the same server that
runs the aggregator also serves the PWA to your phone. If the server is
compromised, it can ship malicious client code to the phone, which then has
access to the encryption keys. The relay is content-blind for routing, not a
defense against a hostile server operator. Trust the server you point your phone
at. See `docs/SELF-HOSTING.md` for mitigation options.

## Known limitations

These are accepted for now. Each has a mitigation you can apply.

- **Anyone with a valid session token can enrol a machine.** The server issues
  a machine's `/agent` token only after the phone confirms that the
  verification codes match, and the host trusts the phone only on that
  confirmation, which carries a MAC under the pairing code that the server
  cannot forge. A pairing you cancel or let expire leaves no token on the
  server and nothing trusted on the host, and a cancelled re-pair keeps the
  machine's current token. But whoever holds a valid session token can claim
  and confirm a pairing themselves, and a machine token does not end when you
  sign out everywhere or change the password. A machine enrolled this way sees
  no transcripts and cannot send commands, but it can send "needs your
  attention" pushes. A phone app from before this check still pairs a
  host-agent from before it the old way, with the token issued when the phone
  claims the code; an updated phone pairs an older host-agent only after you
  confirm. Mitigation: keep the phone app and the host-agents updated. After
  signing out everywhere or changing the password, open **Settings ›
  Machines** and revoke any machine you do not recognise. Links in
  transcripts never open the pairing prompt.
- **An old web app sends the session token in the `/client` WebSocket URL.**
  The current web app offers the token as a WebSocket subprotocol, a request
  header that proxies do not log by default. A phone keeps an older build
  until its service worker updates, and that build puts the token in the URL
  query; the server still accepts this form for now. Reverse proxies log
  request URLs by default, so the access log can hold those tokens (up to 30
  days with "Keep me signed in"). On plain HTTP the token crosses the network
  in clear either way. The server closes a `/client` socket when its token
  expires or the password changes, and signing out everywhere ends every
  token. Mitigation: open the app once after an update so the phone runs the
  current build, keep the access log private, or log `$uri` instead of
  `$request` for `/client`. Use HTTPS when the phone leaves your own network.
- **Behind a proxy that hides client addresses, a sustained flood can still
  slow sign-in for everyone.** Without `trustProxy` (or behind an SNI
  passthrough without PROXY protocol) every request looks alike. Password
  tries then share one budget: 20 at once, then one every 30 seconds. Someone
  guessing at that rate keeps password sign-in busy while they keep it up; it
  clears 30 seconds after they stop. Pending passkey logins and pairings are
  displaced oldest first when their 256-slot table is full, so a fast enough
  flood can cancel one before it completes (about 25 requests a second cancel
  a login within 10 seconds; about 4 a second cancel a pairing within a
  minute), though it can no longer refuse one outright. Mitigation: use
  passkeys, and give the server real client addresses (`trustProxy: true`
  behind a proxy that sets `X-Real-IP` itself) so each client gets its own
  limit.
- **The optional server Collab relay cannot tell who may use a room.** New setups
  do not use it: the host-agent serves its own relay on `127.0.0.1`, reachable
  only from local processes. The aggregator's relay (`server.collabRelay`) still
  serves omp sessions opened with an old `collab.relayUrl` and older agents. omp
  dials `wss://<relay>/r/<roomId>?role=host` (or `role=guest`) with no credential:
  it keeps only the origin of `collab.relayUrl`, so no secret can ride along.
  Anyone who learns a room id can join that room; every Collab link holds it.
  Without the room key a guest reads nothing and cannot prompt, but the relay
  forwards its frames to the host, so a flood makes the relay drop the host
  until omp reconnects. A second host join is refused while the current host
  answers a ping within 3 seconds. A host that stays silent that long (its
  network dropped, or its omp process stalled) loses the room to the
  newcomer. A view link also holds the room key, so its holder could then read
  what the phone sends to that session and show it a false transcript, until
  omp gives up on the room (150 seconds) and, with `collab.autoStart` on, hosts
  a new one under a new id. Mitigation: use the loopback relay, share Collab
  links only with people you trust, and keep `server.collabRelay` off. Closing
  this fully needs omp to send a credential when it dials the relay.
