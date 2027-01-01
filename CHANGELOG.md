# Changelog

All notable changes to omp-remote are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Notes on what a reply embeds. Note, under a video, a sound, a picture or a comparison, stops what plays and takes a line of text. A tap on the picture marks a spot, a drag an area. The agent gets the file, the time, the frame and the pixels of the original file, also when the phone plays a small or cut copy: `out/clip.mp4 at 1:06.20 (frame 1986), spot 640,360 in 1280x720: too dark`. Notes wait in a row above the message box, over a reload too, and go with your next message. Tap the row to read, change or delete them; Send now sends them alone and keeps your draft. A slash command leaves them waiting. Deploy: web, then host-agents.
- Sets of pictures: `<iframe src="looks/*.webp">` or `a.png?set=b.png|c.png` shows one picture at a time over a row of small ones, 200 at most. Pick chooses pictures for your next message, Unpick takes one back. Only small copies load until you open a picture. Deploy: web, then host-agents.
- A video, picture or comparison in a reply fills the screen; Back or Escape returns. Deploy: web.
- A session started from the phone in a terminal tells its agent how to embed files and how your notes arrive. Deploy: host-agents; sessions started after the update.
- Paste image in the composer's + menu attaches the picture on the phone's clipboard, such as a copied screenshot or photo. The phone's own Paste never offers a picture there. The browser asks for permission the first time; the composer says while it waits for that, and why a paste was refused. Browsers allow it only over HTTPS (or on localhost), so on a plain-HTTP address the entry is hidden. Deploy: web.

### Fixed

- A file opened in the newest reply stays where you tapped it. Before, it grew out of the top of the screen. Deploy: web.
- A large PNG or WebP that is still over 8 MB after it is scaled down goes up as a JPEG instead of being refused. Deploy: web.

## [0.7.0] - 2026-12-30

Tested with omp 19.8.6.

### Added

- A video, sound or HTML file that a reply embeds with an `<iframe>` opens on the phone. Until now it was only a name. A tap fetches it from the host: a video as a small copy (at most 24 MB), sound, a page that runs its scripts, or two pictures or two videos with a line between them that you move. `clip.mp4#t=1:23` sends just that moment, up to 90 seconds. Nothing loads before the tap, so no mobile data is spent. Videos need ffmpeg on the host. Deploy: server, then web, then host-agents. If nginx serves the web app itself, it needs new headers (`docs/omp-remote/PUBLIC-SERVER.md`).
- The session header says how long the next message still reads the conversation from the prompt cache: "Cache 43 min", in the warning colour for the last ten minutes, then "Cache expired". The Model and effort sheet has the exact time, or why nothing is cached, and how many tokens the next message sends again. It shows while the session is idle. Deploy: web, then host-agents; omp sessions started after the update.

### Changed

- The orb beside a session shows what omp does there: it thinks, searches or reads, runs a tool, writes, waits for its subagents, or is paused until a retry. A session that asks you something has a yellow "?", one that needs an approval a red "!"; before, these showed no orb. The conversation's background shows the same, except while a request waits on you. The orb has the theme's colours, light and dark, and one that is paused holds still. Quick tool calls no longer make it flicker. Deploy: web.
- Fast mode is a switch in the Model and effort sheet, no longer a button beside Send. While it is on, the model chip shows ⚡. Deploy: web.
- Usage says how far a limit is from an even pace, such as "20% under pace", where it said "lasts". Each account's row has its own pace in points: −20 is 20 points under, +12 is 12 over. "runs out in 16h" and "used up" stay. Deploy: web.

### Fixed

- A video you attach plays in the message again. The server's Content-Security-Policy blocked it. Deploy: server.
- The orb no longer disappears during a turn because an earlier finished turn was not looked at yet, a background command that runs on after a turn no longer looks like work of the agent, and a session on an offline machine no longer looks busy. Deploy: web.
- The + on a project heading opens New session in that project again. When its sessions wrote the drive letter in different case, the + opened the project list instead. Deploy: web.
- A project shows once in New session. When programs on a Windows host wrote its drive letter in different case (`d:\x` and `D:\x`), the list had it twice. Doubles saved on a device merge when the app loads. Deploy: web.

## [0.6.0] - 2026-12-24

Tested with omp 19.8.6.

### Added

- Code in a reply is easier to read on the phone: keywords, strings, numbers, calls, types and keys each have a colour, comments are muted, and a `diff` block tints its added lines green and its removed lines red, with the file its fence names above it. Deploy: web.
- Image files a reply shows with `<img src="path">` or `![…](path)` appear in their place on the phone. The host-agent reads the file once the reply is done and sends it over the encrypted channel like any other image; it opens no network path. Pictures in a question form show too, up to 1 MB together. A web image or an embedded page is a link, so nothing loads from another server until you tap it. Deploy: web, then host-agents; for sessions without Collab, omp sessions started after the update.
- Mermaid diagrams show as pictures on the phone, in a reply and in a question form: flowcharts, state, sequence, class and ER diagrams and xy charts, the kinds omp's own terminal draws. Other kinds still show their source. LaTeX math (`$…$`, `$$…$$`, `\(…\)`, `\[…\]`) is typeset, with its colours. Both renderers load the first time a reply needs one, so updates of the app stay as small as before. Deploy: web.
- Drawings show as pictures on the phone. omp has the agent draw layouts and mockups in `svg` code blocks, and the phone showed their source. A drawing now takes the theme's colours, in a reply and in a question form, and a tap opens it full screen to zoom, pan or download. One the browser cannot draw still shows its source. Deploy: web.
- New `config.json` setting `agent.hidePrompts`: regular expressions for past sessions to leave out of Past sessions on the phone, matched against each session's first prompt, also when the session has a title. Use it for sessions a script starts with the same prompt each time. A running session still shows in the session list, and a hidden one can still be continued. It is empty by default, so the list does not change until you set it. Deploy: host-agents.
- omp 19.6's reply blocks show as such on the phone. omp now has the agent write `:::note Title` … `:::` blocks, and the phone showed their fence lines as text. A note, tip, important, warning, caution or insight block is a notice in its colour, a `details` block a section that opens on a tap, and each tab, column or card a titled section, one under the other. Steps, stats and trees show their lists. GitHub's `> [!NOTE]` alerts show as notices too. Deploy: web.
- Past sessions show a conversation that rewinds, edits and retries split into several sessions once, as its newest session, as omp's own resume list does since omp 19.4.5. The older ones resumed branches the conversation had left. Deploy: host-agents.
- The phone shows omp 19.6's precise mode as a Precise chip beside the model chip, and a tap on it leaves precise mode. Plan mode and Start goal now work in a session in precise mode: omp lets only one of these modes be on, so the phone leaves precise mode first, then switches. Before, the phone did not show precise mode, and a Plan or Goal switch failed with "Exit precise mode first." Only the desk enters precise mode (`/precise`). Deploy: web, then host-agents; omp sessions started after the update.
- Rewind a session from the phone. "Rewind to here" in a message's ⋯ menu takes the session back to before that message and puts its text in the message box. "Session tree" in the session's menu shows every branch, where the session is, and when each branch was last active; pick an entry to move there, also back to a branch you left. If the session works, the phone first says what stops. A summary of the branch you leave is optional. A rewind made at the desk shows on the phone at once, also in a Collab session. Needs omp 19.4.3 or newer. Deploy: web, then host-agents; omp sessions started after the update.
- The phone says when a turn failed and why: "Usage limit reached (429)", "Refused (bio)", "Provider error (502)" and the like, with the full message on a tap. Before, a turn that ran into a usage limit or a refusal just stayed empty. The session list says "Error", and the push says "Turn failed". While omp still retries, no error shows. A message whose turn failed before it did anything has a Resend button: when you run out of usage, omp sends queued messages into the limit, where they fail one after another, and never sends them again. Deploy: web, then host-agents; for sessions without Collab, omp sessions started after the update.
- The phone says when omp compacts a session's context or waits to retry a failed request: "Compacting…" or "Retrying…" beside the model in the session list, and a line above the message input. Since omp 19.5 a long session that sat idle compacts before it takes the next prompt, and the phone showed nothing meanwhile. Without Collab, a compaction started at the desk with `/compact` does not show. Deploy: web, then host-agents; for sessions without Collab, omp sessions started after the update.
- The phone tells you more of what omp does while you are away. Deploy: aggregator, web, then host-agents; omp sessions started after the update.
  - A wait for a usage limit says why and until when: "Usage limit reached, retries 14:30", for the session and for its subagents. A wait over 15 minutes also sends one push.
  - When omp stops unexpectedly in the middle of a run, you get a push, and the session says so. Before, it looked like a normal end.
  - What omp itself reports shows in the conversation: the cost cap that stopped a run, a compaction that did not help, a scheduled prompt that failed. A reply cut off at the model's output limit is marked. Collab sessions only, except for the cut reply.
  - A dialog that only the desk shows, such as an extension's confirm, reads "Waiting at the desk".
  - An edit that changed only some of its files lists the ones it did not apply. Collab sessions only.

### Changed

- A diagram or drawing in a reply or a question form has a small magnifier under its corner, which says that a tap opens it to zoom. Deploy: web.
- A pairing link that opens in the installed app uses the window that is already open instead of a second one. Installed apps stay installed. Deploy: web.
- Usage shows each plan limit first, with your accounts under it: all accounts together, then a row per account with its percent, when it resets and a dot on the one in use. Each limit says whether it lasts until the reset, runs out before it, or is used up, and saved resets are listed with what they clear and when they expire. Settings > Appearance > Usage layout switches to one block per account, and the times follow the date and time format chosen there. A tap on a limit's name folds it to one line with its verdict and percent; the device remembers it. Two machines signed in to different accounts of one provider now show both; before, only the newest reading showed. A name you give an account in `usage-names.json` (in omp's agent directory) shows here too. The app sees no full email. Deploy: web and host-agents, in any order.
- The session list says "Needs your answer", "Finished" or "Error" in words beside the model. Before, only the border's colour told. Deploy: web.
- The server no longer takes the sign-in token in the `/client` URL, where a proxy can log it. App versions from before 2026-11-13 sent it there; such an app connects again after it is closed and opened once. Deploy: aggregator.
- omp-remote targets omp 19.8.6. `omp-remote doctor` names it as the omp this version was tested with.

### Fixed

- A conversation left open while the connection was away has no hole any more: "Load earlier" brings the missing part. Old messages no longer appear below the newest answer after a reconnect. Deploy: web.
- Failed and cancelled background jobs and subagents say so. The phone called each of them done, and a failed card could turn green again after a reconnect. Deploy: web, then host-agents; omp sessions started after the update.
- End session stops a running turn, its queue and its background jobs, as its dialog says. Before, omp waited for the turn to finish, and stayed open if a message was queued or a job ran. If the session stays open, the phone says so. Deploy: web, then host-agents; omp sessions started after the update.
- A queued message taken back at the desk reads "not delivered" on the phone instead of "queued…" for good. Deploy: host-agents; omp sessions started after the update.
- A Collab session whose history holds an `@file` mention or a `!command` from the desk shows all of it. Up to half a megabyte of conversation around it was missing. Deploy: host-agents.
- "Not reachable. Restart this omp session" no longer shows for a healthy session after one slow answer. A session whose connection inside the machine is down says "Reconnecting" instead of a frozen "working". Deploy: web, then host-agents.
- A push that the push service refuses for the moment is sent again, and a run that ends while the host-agent restarts still sends its push. Deploy: aggregator, then host-agents.
- Compact no longer says that it "did not show up" while it runs, and says why omp refused it. A session you left and resumed in the same terminal is no longer shown as ended. Deploy: web, then host-agents; omp sessions started after the update.
- The approval buttons are as tall as every other button again, and a long choice such as "Approve bash for this session" wraps instead of being cut off. After you answer on a phone, the keyboard no longer opens over the reply. Deploy: web.
- Resend on a message that was not delivered sends its photos again. It always said the photos were no longer on the phone, because the app's own security policy blocked reading them. Deploy: web.
- The Fast chip shows in Collab sessions, where it never did, and in sessions without Collab also while fast mode is off. It follows `/fast` and a model switch at the desk within a few seconds, and hides for a model without fast mode. Deploy: host-agents; omp sessions started after the update.
- End, a mode switch, a rename or a job stop for a session that is no longer running says so, instead of asking you to restart omp. While the session's bridge reconnects, it says to try again. Deploy: host-agents.
- When omp drops the objective of a goal started from the phone, for example at the cost cap, the phone says that no work started and why. Deploy: omp sessions started after the update.
- Without Collab, a session that ends while you read it stays on screen with "This session has ended" and Continue, as Collab sessions do. Deploy: host-agents.
- On Windows, where omp is an npm-style `.cmd` shim, a session started from the phone no longer runs a `node` that lies in the project folder. Programs omp starts there find one in their own folder only with `.\`. Deploy: host-agents.
- The host-agent closes a local connection that sends an endless line, instead of filling its memory. Deploy: host-agents; omp sessions started after the update.
- The line colours of a `diff` block reach its right edge. The copy button now sits above the diff. Deploy: web.
- Settings > About has space above "Connection" and "Recent updates", as the other pages do. Deploy: web.
- A plan omp puts up for review shows on the phone in a Collab session too, as it did without Collab: approve it, save it, or answer with feedback to refine it. After Save the question stays, since omp keeps the review open. The plan shows formatted above the choices, not as Markdown source. Deploy: web, then host-agents; omp sessions started after the update.
- Right after pairing, the "Paired" message no longer covers Usage and Settings, and the new machine reads "Connecting…" instead of "Offline" for the first 30 seconds. Deploy: web.
- A session that waits for a background job omp resumes it from, or that retries after an error, no longer counts as finished in a Collab session: no notification and no "Finished" until its work ends. Deploy: host-agents.
- A message you sent without a connection survives the app being closed. Reopened, the app shows it as "Not delivered" with Resend and Discard; it never sends one by itself. The text is kept on the device for up to 7 days, photos are not. Deploy: web.
- Answers half filled into a question survive the app being closed, up to the question being answered. Passwords are not kept. Deploy: web.
- A session whose omp closes while you read it stays on screen with "This session has ended" and Continue, and its row under Recently ended opens it. Before, the app went back to the list and the row did nothing. Deploy: web.
- A session that waits on your answer opens at the top of the question instead of at its Send button. Deploy: web.
- After a restart of the host-agent, a message omp still has in its queue shows as waiting again instead of "Not delivered", and Resend never makes omp run a message twice. Deploy: web, then host-agents; omp sessions started after the update.
- A message to an omp that closes before it took the message in shows as "Not delivered" at once, with the reason. Before, it stayed "Queued…" until the next reconnect. Stop, a message or a model change for a session that is no longer running says so instead of counting as sent. Deploy: web, then host-agents.
- A command such as `/skill` can be followed by as much text as a plain message holds. Over 8000 characters it was refused without a word. Deploy: web, then host-agents; in a session whose omp started before the update, the phone says to restart omp.
- A model or effort switch omp cannot make says why at once. Deploy: web, then host-agents; omp sessions started after the update.
- A session moved to another folder at the desk (`/move`, `omp mv`) shows under its new project at once. Deploy: host-agents; omp sessions started after the update.
- Closing the newer of two omps that run one session without Collab keeps the session on the phone, on the older one. Deploy: host-agents.
- A frame from omp that is longer or other than expected no longer makes the session vanish and return twice a second. The host-agent skips it and logs its type. Deploy: host-agents; omp sessions started after the update.
- One network error during pairing no longer ends it, and a lost reply no longer leaves the machine's name taken on the server. Deploy: aggregator, then host-agents.
- Past sessions opens faster: the host-agent reads a session file again only when it changed, and Continue finds a session by its file name. Deploy: host-agents.
- The Windows restart delay starts over after the host-agent ran for more than ten minutes. Deploy: host-agents (`omp-remote install`).
- Download in the image viewer saves the file through the browser's save dialog again. The app's own security policy refused how it read the image, so the dialog left an empty file and a second download began. Deploy: web.
- An omp pass account (omp 19.8+) shows in Usage as "omp pass", its two meters named "omp pass (5 Hour)" and "omp pass (Weekly)". Before, it showed as "stencil" with two meters both called "omp pass". Deploy: web, then host-agents.
- A request that a `/btw` side answer passes to the session (Inject, Steer with this, and what a side answer to a message sent mid-turn forwards) shows on the phone as your message labelled "btw → main", as the desk shows it. Since omp 19.8.2 such a request is no longer a plain user message: a session without Collab did not show it on the phone at all, and a Collab session showed it as a collapsed "Btw inject" notice. Deploy: web, then host-agents; omp sessions started after the update.
- A rewind at the desk (Esc Esc, `/branch`, `/rewind`, `/tree`, a turn's Edit or Retry) shows on the phone again. Since omp 19.4.9 a rewind stays in its session, and the phone kept the rewound turns and added the new ones under them. The phone now drops the rewound turns, as the desk does, and a `/tree` move back shows them again. Deploy: web, then host-agents; omp sessions started after the update.
- A plan review in a Collab session asks on the phone once. omp 19.4.10 started showing the review to Collab guests itself, so the phone showed two cards for one review. The phone's card stays, with free text as Refine feedback. Deploy: host-agents.
- Questions in a table with one option per row show each option by its row's text, as omp 19.4.8+ asks them. The phone showed the column header for every option, and in a Collab session the answer did not reach omp. Deploy: web, then host-agents.
- Continue on a past session that is still running on the machine opens the running session again. Since omp 19.5.0 omp's lease check reads a session that an omp started before the update holds as free, so the phone started a second copy of it. Deploy: host-agents.
- The desk only counts a question as seen when its terminal has the focus. On Windows with omp 19.4.6 or later, a terminal reported focus at the first key and never lost it, so input in any other window marked its questions as seen and the phone got no notification. Deploy: host-agents; omp sessions started after the update.
- The model picker's roles follow the model preset a session is on (`/modelpreset switch`, omp 19.6+), not only the `modelRoles` in omp's config. Deploy: host-agents; omp sessions started after the update.
- A subagent's transcript is read again from the start when omp rewrote its file, also when the new file is as long as the old one (omp 19.4.8+). Deploy: host-agents.

## [0.5.2] - 2026-12-07

Tested with omp 19.4.6.

### Fixed

- A machine no longer goes offline after `omp-remote pair` until its agent restarts. `pair` renews the machine's token, and the running agent kept presenting the old one; once anything dialled the server with the new token (`omp-remote doctor` probing it was enough), the server retired the old one and refused the agent on every retry. The running agent now picks up the renewed token within a few seconds and reconnects with it, and a probe like doctor's no longer retires the old token. Deploy: server, then host-agents.

## [0.5.1] - 2026-12-06

Tested with omp 19.4.6.

### Changed

- `omp-remote run` in a terminal shows only what a person needs: the addresses, the pairing code and QR, and warnings. The agent's JSON log lines go to `~/.omp-remote/foreground.log`, and `run` prints that path; each agent warning shows as one line that names it. The installed service logs as before (`~/.omp-remote/omp-remote.log` on Windows, the journal on Linux).
- `omp-remote run` says when omp sessions cannot show yet because the omp bridge is not installed, and that `omp-remote install` installs it.
- After pairing, the terminal names the device by its Device ID, the tag the app's Settings and `omp-remote devices` show, not by its public key.
- Pairing wording matches on both sides. The terminal says that the phone's verification code must match the one that appears there once the phone connects, and the phone's sheet is called "Compare verification codes".
- Settings > Account says that `omp-remote pair` on a revoked machine brings it back. It said the machine had to join again, which `omp-remote join` refuses on a machine that is already set up.
- `omp-remote doctor` right after `init` exits 0: nothing paired yet is the expected state there. "first run" shows as a warning that says to run `omp-remote run`, and a bridge that is not installed yet is skipped with a pointer to `omp-remote install` instead of failing.
- The web build no longer prints warnings that look like a failure: the Vite config imports with a file extension, the size limit fits the one bundle the app ships on purpose, and Rolldown's plugin timing report is off.

### Fixed

- `omp-remote init` no longer hangs when its answers come from a pipe without `--password-stdin`. Every question now reads from one reader of the piped input.
- An omp session no longer loses its link to the host-agent for good when the `ipc-token` file in the state dir is rewritten. Before, each session read the token once at start, and after the next host-agent restart every session started earlier was refused every 30 s (`ipc_session_rejected` `authentication-failed` in the service log). Bridges now read the file for every connect, and a running host-agent also admits the token the file holds now. Sessions started before this update keep the old bridge: restart them after such a rewrite. Deploy: host-agents.
- `bun test` no longer touches the machine's own omp-remote install. A test that timed out kept running after its cleanup and could delete or rewrite files in `~/.omp-remote`, the live `ipc-token` among them; every test run now gets its own temporary state dir and IPC endpoint.

## [0.5.0] - 2026-12-06

Tested with omp 19.4.6.

### Added

- **Stop a background job from the phone.** Each running job in a session's job strip has a Stop button. A second tap in its confirm stops that one job, as `/jobs kill` does at the desk, and leaves the turn running. It needs omp 19.3 or later, and an omp session started after the update. Deploy: web, then host-agents.

- **Yes/no cards in forms.** A question form with omp 19.4's swipe cards (`<booldeck>`) opens whole on the phone. Each card shows its content and a choice of its own two answers plus Skip. A Mermaid diagram in a form shows as its source. Deploy: web, then host-agents.

- **Chat with a subagent.** A subagent's view (open it from the agents sheet) has a message bar at its bottom. What you send goes to that subagent through omp's Collab room: omp steers it into a running subagent's turn, starts a turn in an idle one, and revives a parked one first. Ctrl or Cmd+Enter sends, as in the composer. The message shows in the view as "steering in…" until the subagent's transcript shows it. If omp refuses it (a subagent it cannot revive, for example), the view shows omp's reason and marks the message not delivered; a message the session never got because it stayed unreachable for a minute is marked the same way. The bar shows only for Collab sessions whose host-agent offers it (`agentChat` in its features), so an older host-agent shows no bar. There is no way to stop or kill a subagent from the phone. Deploy order: web, then host-agent.

- **Date and time format.** Settings > Appearance has a Date and time choice: System (this browser's language, as before), 24-hour day first ("27 Nov, 14:05"), 24-hour numeric ("27.11. 14:05") or ISO ("2026-11-27 14:05"). It applies at once, open sessions included, to every date and time the app writes out: message and thinking times and their tooltips, the update times and last-seen tooltips in About, the passkey and machine dates in Account, and the last-seen tooltips in Machines. A date in the current year leaves out its year, except in ISO; a tooltip always shows it. Each device keeps its own choice. With System, a message from an earlier year now shows its year, tooltips no longer show seconds, and Account's dates in the current year leave out the year. Relative times such as "5 minutes ago" stay in English. Deploy: web.

- **Notification diagnostics in the console.** The app's page and its service worker log what the notification paths do, for a `chrome://inspect` session on the phone: each tapped notification's record and how its session opened, which notifications show when you see a session, and what each push did, including whether the after-push sweep ran. Each line starts `[notify]` and names notifications by tag (machine and session id), never by title or text. The lines stay in the browser console; nothing is sent anywhere. DevTools attached to a service worker keeps it running, so to see whether Chrome stops the worker before its sweep, read the worker's lines on `chrome://serviceworker-internals` instead (not yet checked on a phone). Deploy: web.

- **New session from a project's heading.** Each project heading in the session list ends in a +. It opens New session on that machine in the project's own folder, with the machine's default model, so Start is one tap away. For a project whose sessions run in worktrees, that folder is the main checkout, not a worktree. A machine whose host-agent predates project icons names no folder, so the + opens New session with the project list showing; the + of a heading that two folders share does the same. The pinned block and "Recently ended" have no +. On touch the + is a 44 px target, and the heading line grows to fit it. Deploy: web.

- **Update now.** While a new build waits to load (you were using the app when it arrived), the rail offers it with an "Update now" button at the top of its buttons, above New session, until the app loads the new build. On a phone that rail is the session list. The button slowly alternates between black and white, about once every 2.4 seconds (Hardpoint 0.8.0's `attention` Button). Hover, press and keyboard focus stop it, and with reduced motion on it stays white. Nothing else offers the update: no toast and no notice, on a phone or a desktop. Once the build has loaded, a toast still says which build is running. The app still loads the new build on its own the next time it goes to the background, unless that would lose a draft, a passkey prompt or work under way; then it waits for the button. Deploy: web.

- **Project icons.** A project with an `icon.svg` (else an `icon.png`, at most 32 KB) in its root folder shows that icon beside its name: on its heading in the session list, at the start of an open session's location line, and on its row in New session's project list. The app draws it as authored, in its own colours, fitted and centred in a small square. Every worktree of a repo shows the main checkout's icon. The host-agent reads the icons from its own disk and sends them over the sealed channel when a device connects and when the set of listed projects changes. The device keeps them, so a cold start draws them at once and a project with no session running keeps its icon in New session. A project without an icon shows nothing extra. Deploy: web and host-agent in either order; an older app ignores the icons.

- **Several devices per machine.** A machine now serves every device you pair with it, so a phone and a desktop browser can watch the same sessions at once. Before, each machine served one phone, and pairing another replaced it. Each device has its own sealed channel to the machine, on route `machineId/deviceTag`, where the tag is a hash of the device's public key; the server delivers each message only to the device it names. Push is per device too: the host-agent sends one notification per trusted device, sealed for that device, and the server sends it only to that device's subscriptions. Closing a notification on one device closes it on the others. `omp-remote pair` adds a device and the running agent picks it up within a few seconds, with no restart. The new `omp-remote devices` lists the devices a machine serves (tag and pairing date, oldest first), and `omp-remote devices remove <tag>` removes one (a unique start of the tag is enough); a removed device shows "no longer paired". Settings > Machines shows this device's ID to match that list. `omp-remote doctor` checks "paired devices" in place of "paired phone". The away time before a machine pushes (Settings > Machines) is now one setting per machine: the machine sends its value to every device, and a device sends it only when you change it, so a newly paired device no longer resets it to 2 minutes. The server now also learns each device's pseudonymous tag. **Upgrade:** `agent.phoneId` is deprecated. On start the agent trims `pairing.json` to the one phone the old rule served, keeping devices paired with the new `omp-remote pair`, and removes `phoneId` from `config.json`; pair the other devices again with `omp-remote pair`. Deploy order: aggregator, then web, then every host-agent (the aggregator keeps the old routes for older agents and apps meanwhile). Each device must reopen the app to load the new build.

- **Open phone sessions in VS Code.** New session and Continue have an "Open in" choice: Terminal or VS Code. With VS Code, the session opens in the window that has the project folder open, or in a new window on the project if none has it. The [omp-manager](https://marketplace.visualstudio.com/items?itemName=mystravil.omp-manager) extension (0.4.0 or later) opens the session and can close a window it opened for one once its last session ends (`omp.closeLaunchedWindow`, on by default). The machine's default is `agent.spawnIn` in `config.json` (`"terminal"` unless you set `"vscode"`), so nothing changes unless you opt in. VS Code shows as an option once the extension has run in a VS Code window on that machine. If no VS Code window takes the session within about 40 seconds, the machine opens it in the terminal instead. `omp-remote doctor` reports whether the extension is set up. Deploy order: web, then the host-agent.

- **Video attachments.** Attach offers "Record video" next to "Take photo", and "Choose existing" picks videos as well as photos (up to 256 MB). Models read only text and images, so the machine saves the video to a file (`omp-remote-uploads/<session>/` in the system temp folder, checked against its SHA-256) and the message omp receives ends with a line naming that file's full path, which the agent opens with its own tools. Your message shows the video, playable, from the phone's copy, and Resend uploads it again. Saved videos are deleted a day later. A model that cannot read images still takes videos: Attach then offers videos only. Uploads, photos included, now send at most about 3 MB ahead of what the machine has confirmed and read the file a piece at a time, so a large video neither fills the phone's memory nor trips the relay's backlog limit; removing an attachment while it uploads stops the upload. A machine whose bridge predates this answers "This machine cannot take videos yet". Deploy order: bridge (`omp-remote install`, then new omp sessions) with the host-agent, then web.

- **`/clear` at the desk clears the phone too.** omp's `/clear` empties a session's conversation in place and keeps its id. The phone now drops that session's earlier messages and tool cards at once and shows only what follows; prompts it sent that the session has not taken in yet stay. This works for Collab and IPC-feed sessions. The host-agent forgets the cleared rows and leaves them out when a Collab room re-sends the session's history, and the bridge names the session's last `/clear` again whenever it reconnects, so a restarted host-agent and a phone that was away catch up. Tool cards now carry the time of their call (`at`). Needs omp 18.20.1 or later, the first to tell extensions about a `/clear`; with an older omp nothing changes. Deploy order: web, then the host-agent and bridge (`omp-remote install`); an omp session started before the install keeps its old bridge until it restarts.
- `omp-remote passwd --disable-password-sign-in` turns password sign-in off from the server machine (with the server stopped), the counterpart of `--enable-password-sign-in`. It refuses while passkeys are off or none is registered, since nothing else could sign in.
- Settings > About shows each machine's host-agent build (its short commit and package version) under Connection, and says when it is not the build this app runs: "Build differs from this app. Run omp-remote install on <machine>, or reopen the app." The host-agent sends them in every `replayStart`; an older agent sends nothing and the machine shows no build line and no note. A build outside git (no commit) shows only the version and is never flagged. `omp-remote doctor` prints the running agent's build, read from its `agent_listening` log line, and warns when the checkout is on another commit than the running agent. Deploy order: web first, then the host-agent; an older web ignores the new fields.
- A tool approval from a Collab session shows omp's own choices on the phone: Approve Once (or Approve), the directory and file grants and their Always forms, approve for this session, and Deny. Each is a button; the one you tap is what omp gets. An older app only recognises buttons named Approve and Deny: on a prompt that offers grants (where omp says "Approve Once"), it can only Deny, so approve at the terminal or reopen the app to update it. Deploy order: web first, then the host-agent.
- Past sessions in New session can list every project on the machine. The "All projects" button above the list asks for the newest 200 stored sessions of all projects (newest first); each row names its project folder, and resuming one starts in that folder, which New session then shows as the chosen project. With no project chosen, Past sessions opens straight in All projects. The button appears only for a machine whose host-agent says it can answer (a new `historyAllProjects` flag in its session snapshot); an older host-agent never sees the request, since it would drop it unanswered. The protocol change is additive: `historyRequest` and `history` may omit `cwd` (all projects), and an all-projects `HistoryEntry` carries its own `cwd`. Deploy order: host-agent first (its snapshot is what enables the button), then the web app. An older web app ignores the flag and works as before.
- `omp-remote --version` prints the version and, in a checkout, the commit.
- `omp-remote doctor` also checks that `omp` runs and is recent enough, that the installed bridge matches the checkout's, that the agent is connected to the server (from the service log), that the service is installed, that `server.publicUrl` answers through the proxy, that the web app is not older than its source, and that `agent.collab` has a relay. Its "host-agent running" check now talks to the agent of this state dir; on Windows it used to pass whenever any omp-remote agent held the one fixed pipe name. A check whose server is down is `skip`, not a second `FAIL`, and right after `init` one "first run" line replaces the failures that only the first `run` can fix.
- Upgrading is documented (README, `docs/SELF-HOSTING.md`, `docs/omp-remote/PUBLIC-SERVER.md`): `git pull`, `bun install`, `omp-remote install`, then restart open omp sessions, since they keep the bridge they started with. `omp-remote install` now rebuilds the web app, so a pull no longer leaves the server serving an old phone app, and prints that open omp sessions keep the old bridge. `omp-remote run` rebuilds a web app that is older than its source too.
- A Collab section in `docs/SELF-HOSTING.md` lists everything Collab needs: `server.collabRelay`, `agent.collab`, `OMP_REMOTE_MODE=collab` in omp's environment, and omp's `collab.relayUrl` and `collab.autoStart`. With `agent.collab` on, `omp-remote install` sets `OMP_REMOTE_MODE=collab` for the service, so sessions started from the phone run in Collab mode.
- On Linux, `omp-remote install` gives the systemd unit a `PATH` with the directories where it found bun and `omp`, so the service finds `omp` as your shell does. The docs now say to run `loginctl enable-linger`, and that starting a session from the phone needs a graphical terminal on the host. On Windows, `omp-remote run` and the docs say to allow Bun through the firewall for the phone to connect.
- `omp-remote uninstall` removes the omp bridge too, and says what else to remove for a full uninstall. `install` and `uninstall` prune the bridge backups in `~/.omp/agent/extensions/` (two stay after an install, one after an uninstall); they used to pile up without limit.
- Fold a machine in the session list. Tap its heading to hide its sessions and tap again to show them; the session count stays visible. This phone remembers which machines are folded.
- Usage. The new Usage button, between New session and Settings, shows your provider plan limits: one bar per limit (for Claude, the 5-hour, 7-day and Fable windows), with how long until each resets and whether you are under or over pace. Each machine asks omp for these every 5 minutes. An account several machines share is shown once, from the newest reading. The phone keeps the last reading, so it still shows while a machine is offline, marked "Out of date" after 15 minutes.
- The phone shows the model's thinking in Collab sessions. Each reply's reasoning appears as a collapsible "thinking" block above the reply, while it streams and after a reconnect. Long reasoning keeps its last 16 KB; redacted reasoning is not shown.
- A message that shows "not delivered" can be sent again: tap Resend on it, or tap its "not delivered" label. It goes again in the same bubble, under the same id, so the machine never runs it twice: if the first send reached omp after all, the machine holds the repeat back and confirms the bubble. The machine remembers each message for an hour, in memory only, so a resend right after the host-agent restarts can still run twice. Photos are uploaded again from the phone's own copies; if those are gone, Resend asks before sending the text alone. Resend is off while the machine is offline and gone once the session has ended.
- The host-agent keeps the whole output of every tool call whose card shows only its first 30 lines or 1500 characters, and sends it to a phone that asks for it. It keeps up to 2 MiB per session, in memory only, dropping the oldest output first; a host-agent restart forgets it. Such a card's end now says it was cut. Collab sessions only: a session the bridge feeds over IPC sends previews alone.
- Code blocks in assistant messages have a Copy button at their top right, which copies the block's exact source. "Copied" appears once the text is on the clipboard. The browser allows copying only over HTTPS (or on localhost), so on a plain-HTTP address the button is hidden.
- Message drafts survive a reload. The phone saves each session's unsent message text in this browser's storage while you type and when the app goes to the background, so Android closing the app in the background no longer loses a long prompt; the text comes back when the session opens. Sending clears it, and a draft older than 7 days is dropped. Photos and answers typed into a question still stay in memory only, so an update still waits for you while those are unsent.
- Edit tool cards show the diff. An `edit` call's card shows the lines it removed and added in red and green, with a `-`/`+` gutter and line numbers, and names the changed file (or the number of files) in its header. A card shows at most 60 diff lines; a longer diff ends in "…". Collab sessions only: a session the bridge feeds over IPC still shows the plain result text, and so does a phone or host-agent from before this change.
- A tool card whose output was cut shows "Show full output". Tap it and the card fetches the whole output from the host-agent and shows it in the same scrolling box. If the host-agent no longer keeps that output, the card says "No longer available". A card from an older host-agent, or from a session the bridge feeds over IPC, shows no button.
- Search an open conversation. The magnifier button in the session header opens a search bar; type to highlight every match in the loaded messages and tool output, and step through them with the up and down arrows (Enter goes to the next older match). The view moves to the current match and opens a folded tool card, thinking block or tool group to show it. While you read a match, new replies no longer pull the view to the bottom; "Jump to latest" brings you back. Search covers only what this phone has loaded, not the session's earlier history on the machine.
- Send recent prompts again. The phone keeps the last 20 messages you sent from this browser, across all sessions; a message over 8000 characters is not kept. Hold the Send button and choose Recent to list them, also while the session is idle; tap one to put it in the composer. If the composer already holds text, the prompt goes below it. A tap on Send with an empty composer opens the list too. The list stays in this browser's storage. Holding Send also no longer closes its menu the moment the finger lifts.
- Pin and rename sessions on this phone. The ⋯ button in the session header opens a menu with Pin to top (or Unpin) and Rename. Pinned sessions are listed first under their machine, in a Pinned group above the projects, with the project name next to the model. A name replaces the session's title in the list and the header; save it blank, or tap Use session title, to show the session's own title again. Pins and names stay in this browser: the machine, the relay and your other devices keep the original title and order. The phone remembers at most 200 sessions; the least recently changed are forgotten first.

### Changed

- **Tool approvals in sessions without Collab are omp's own.** The phone shows omp's approval with the terminal's choices (approve once, for this session, the folder or file grants, deny), and the first answer, at the desk or on the phone, wins. A session the phone starts now uses omp's own `--approval-mode`. The bridge's own gate is gone: `--omp-remote-approval` and `OMP_REMOTE_APPROVAL` are retired, and `doctor` warns when `OMP_REMOTE_APPROVAL` is still set. An omp session started before this change that restarts with the old flag runs no tools until you start a new session. Needs omp 19.4.3 or later; `doctor` warns about an older omp when Collab is off. Deploy: host-agents.
- **The phone follows a desk rewind.** When you rewind at the desk (Esc Esc, `/branch`, `/rewind`, Edit and Retry, Edit & resend), a fork from an entry, or a promoted `/btw` answer, omp continues in a new session. The phone now moves its open view there and shows only the turns you kept. Before, it showed the session as ended and the rewound one as a new, unrelated session. The old session stays in Past sessions. Deploy: web, then host-agents.
- Tab in the send options that Send opens alone now closes them and moves on from Send, as Tab does in any menu opened from a button; it used to put focus back on Send. Escape still returns focus to Send, and a long press, ArrowDown or ArrowUp on Send, or a tap with nothing to send still open the menu. The menu is now Hardpoint's `Menu` opened from another control (its `anchor`). Deploy: web.
- The app moves a little where it used to cut. A session you open comes in from the right on a phone, and the session list comes back from the left when you leave it; side by side, the session pane fades to the session you pick, and to the landing when you leave. A new session's start comes in the same way as a session. Opening search fades its row in, unfolding a machine or "Recently ended" fades its list in, and a subagent's view comes in from the right and leaves the same way. The first time a tab (or the installed app) loads, the session list's first rows come in one after another, and so does the first sign-in screen; a reload in the same tab draws them at once. Each move takes 110 to 160 ms and moves only opacity and position, from Hardpoint's motion tokens. Stepping through sessions with Alt+Up and Alt+Down does not move, and with the system's reduced motion setting none of it moves. Dialogs, menus and notices keep Hardpoint's own motion. Deploy: web.
- More of the app moves a little. A session that starts or ends fades in or out of the session list where it sits, and so does a project or a machine that comes or goes with it; the list then closes up. The first list, and the list while you filter it, still draw at once. In a conversation, a new message, tool card, thinking row or notice fades in at its place; nothing around it moves, so a reader keeps their place, and a page of earlier messages, a session's history loading, or what came in while you were in another session draws at once. A row of tool calls that lands together with its group line fades in as one. The connection dot fades from one colour to the next, and it and the other "on its way" marks pulse at Hardpoint's slower live pace (2.4 s, was 1.5 s). A tool card's chevron turns on Hardpoint's expand token as its content fades in. Arriving takes 150 ms and leaving 110 ms, from Hardpoint's motion tokens; only opacity and colour change, and with the system's reduced motion setting none of it moves. Deploy: web.
- An image on its way shows a skeleton block instead of the "loading image…" box. The image keeps its frame from the moment it is announced: the block fills that frame at the size the image last drew at, or at 4:3 up to 360 px wide the first time, and appears only after 300 ms, so a quick image never flashes it. The image then fades in over the block for 150 ms. With reduced motion, or when it arrives before the block showed, it appears at once. Tap still opens the viewer, Download still saves it, and an image drawn again still takes its old size at once. Deploy: web.
- Settings has one page per category, so you never scroll through all of it. On a phone it opens at a list of its categories (Account, Machines, Projects, New sessions, Chat, Notifications, Appearance, About); a category opens as its own page, and Back at its top or Android's back gesture returns to the list. On a wider screen the dialog is 880 px wide and the list stays beside the open page. Pair a machine opens Settings at Machines. Nothing moved out of Settings: each page holds what its section held. Deploy: web.
- The composer has one menu. The + button opens Attach, a Plan mode switch and the send options (Steer or Queue, Aside, Start goal and the recent prompts). The arrow button beside Send is gone, so Send sits alone at the right edge; holding Send still opens the send options alone. The Plan chip shows while plan mode is on, dimmed while it is being turned on, and a tap turns plan mode off. Upload file still needs a session that takes files, Camera a model that reads images, and Plan mode omp's `plan.enabled`. Deploy: web.
- The session list shows which sessions belong to which machine. A machine's name is now 16 px and one weight heavier than a session title (the size of a session title on a phone; from 900 px wide, titles are 14 px), and its projects and sessions sit indented under it. Tapping the machine still folds it, and the fold is kept on the device. An offline or updating label that does not fit beside a long name drops under it instead of breaking the name inside a word. Deploy: web.
- Images in a conversation no longer have + marks over their corners and top edge; only the thin frame around them stays (Hardpoint 0.7.0). Deploy: web.
- On a desktop the session fills the window. The frame around the whole app is gone, so the session list and the session reach the window's edges. The conversation, its messages included, the background-job strip and the composer span the whole session pane; before, they stopped at a column 820 px wide in its middle. Tool cards, code blocks and tables span it too (they widened to about 1100 px before), and your own messages grow up to 88% of it (they stopped at 620 px). The agent's questions, approval text, the session header's location line and the composer's offline, ended and status lines no longer stop at Hardpoint's reading width (about 70 characters). A phone looks the same as before. Deploy: web.
- A subagent's transcript opens in its session's place, drawn as the session is, not in a panel over the agent list. On a desktop it fills the session pane and the session list stays beside it; a phone shows it full screen. It has the session's header bar, with Back, the subagent's status line and its name, and its rows sit in the session's conversation column, so wide code blocks and tables scroll inside themselves as they do in a session and the view itself never scrolls sideways. Before, the whole panel scrolled sideways under a wide row, a 560 px panel on a desktop and full screen on a phone. It opens at the newest row and follows new ones as a session does. Back, Escape and the back gesture return to the session, not to the agent list. Deploy: web.
- **The web app is rebuilt on Svelte 5 and the Hardpoint component library.** It takes Hardpoint's look: square corners, its colours and type, caps button labels. Controls are 36 px with a mouse and 44 px on a touch screen. The build now uses Vite for the app (hashed file names) and Bun for the service worker.
- The app's own icon (favicon, home-screen and maskable icons) is now a square black tile with a titanium frame, the titanium pi and green signal bars, matching the project's root `icon.svg`. Before, the tile had two cut corners and white bars. Deploy: web.
- Settings and New session open full screen on a phone, and a tap outside New session no longer closes it, so a half-filled form is not lost. Menus (session options, send, attach) and pickers (projects, models, Rename) open as bottom sheets below 600 px. The model drawer is a dialog named "Model and effort", and Interrupt and Attach are icon-only. Usage meters are Hardpoint's segmented bars.
- Long conversations draw faster: a redraw skips messages that did not change, search over a long transcript is several times quicker, and dialogs, menus and pickers build their layers only when they first open (Hardpoint 0.3.0 to 0.5.0).
- Every search box (conversation search, session filter, project and model pickers) uses Hardpoint's search field: the browser's blue clear button is gone, a Hardpoint Clear button empties the box and keeps the keyboard up, and the boxes show a placeholder instead of a caps label above them (screen readers still read the label).
- The session list sits beside the conversation from 900 px wide. Below that, the header's Sessions button goes back to the list. Lists show skeleton rows while they load and an empty-state message when empty, and the selected row has Hardpoint's edge and tint.
- Confirmations ("Paired …", "Copied", "Saved", "Updated to <build>") are toasts that pause while hovered or while the page is hidden. The update notice and push offer float in one dock above the composer and the keyboard. The pairing dialog's Back cancels, and it has a close button.
- Markdown keeps code in blocks with a Copy button and tables in a scrolling frame, and task lists no longer print a literal "[x]". An inline image is a button that opens the image viewer, named by its file name. A message's Copy and Resend buttons are 44 px tap targets on a touch screen (Resend was 32 px). An empty free-text answer to a question says "Write an answer before sending." A repeated job shows once in the jobs strip. Project and model pickers mark the current row with an edge and tint instead of a check mark.
- New session picks the project from a popup of its own instead of the phone's native dropdown. The button shows the chosen project's name, its worktree as a chip, and the end of its path. It opens a bottom sheet on a phone, or a centered card on a wide screen, over New session; Close, Escape, back or a tap outside closes only the popup. The popup groups each repo's worktrees under it, folded behind "N worktrees", with a search box once 8 or more projects are remembered, and Custom directory last. Manage in its header adds Hide and Remove to each row. The phone remembers a project's repo from the host's session info, a `<repo>/.worktrees/<name>` path, or a remembered checkout above it with a `worktrees` folder in between. With no default project, New session starts in the first main checkout instead of the first name in the list, which could be a worktree. Web only.
- Sessions in git worktrees list under their repo's header, with the worktree's name as a chip on the row, instead of one header per worktree. The filter finds a session by its worktree or repo name. The host-agent and bridge read the worktree from the checkout's `.git` file (no git process) and send `repo` and `worktree` with each session; for a host-agent that predates this, the app reads a `<repo>/.worktrees/<name>` working directory instead. Deploy order: web first (it works with old host-agents through the path), then the host-agents (bridge via `omp-remote install`).
- Session list rows are denser: 64 px instead of 72 px, the model and worktree share one meta line, and the gaps between groups are tighter, so about two more sessions fit on a phone screen.
- "Keep me signed in" starts on, and the sign-in screen says that without it a sign-in lasts 1 hour.
- The session list has no large "Sessions" heading. A divider line separates the header from the list.
- Resume and Continue go on with unfinished work. On a host with omp 18.10.3 or later, a session whose omp crashed or was killed mid-turn (a closed terminal window, a reboot) resumes with `omp --restore`: it finishes the turn it was in and the subagents it was running, instead of reopening idle. A session that ended normally reopens idle, as before. Older omp still resumes with `--resume`.
- Resume and Continue no longer fork a session that is still open at the desk. On a host with omp 18.14.1 or later, the host first asks omp whether another omp process holds the session (`omp session lease`). If one does and the phone lists that session, the phone opens it ("Already open on the desk") and nothing new starts. If one does but runs without the omp-remote bridge, nothing starts and the phone says "Open in another omp on the desk (not bridged)"; "Open a fork anyway" resumes it as before, which makes omp copy it to a new session. When omp cannot answer (older omp, a failed check), Resume works as before.
- A session started from the phone with "Always ask" or "Write mode" asks for tool approval at the terminal in omp's own approval dialog (omp 18.11 and later) instead of a plain Approve/Deny list. The dialog shows the call on one row and the full input on its expand key. A message you send at the terminal while it waits denies the call, and the agent reads your message next, as with omp's own approvals. Older omp keeps the list. The phone's approval card is unchanged.
- A session waiting on omp's plan review (plan mode, omp 18.10.4 and later) asks you on the phone. The question shows the plan and its choices (execute, compact, keep context, save); any other text you type refines the plan with it as feedback. Answering at the desk closes the question on the phone.
- `deploy:web` and `deploy:aggregator` stop on a dirty tree or a branch other than master, and `deploy:web` stops when the live `sw.js` already holds the commit it would ship (phones would keep the old app). `--force` overrides. A web release unpacks beside the live one and never replaces it in place. The aggregator deploy rolls back on the server when the new build does not answer `POST /auth/login/options`. `bun run deploy` runs the aggregator first, then the web.
- The app sends its sign-in token as a WebSocket subprotocol instead of in the `/client` URL, so proxy logs and URL-handling code never see it. The server still accepts `?token=` from older app builds. Deploy order: aggregator, then web (a new app cannot connect to an older server).
- The Collab relay no longer lets a second `role=host` join take a room whose host is alive. It pings the current host first: an answer within 3 seconds refuses the newcomer (4009) and the session stays on the phone; silence evicts the old host as before, so a host coming back from a network drop still reclaims its room, 3 seconds later than before. omp sends the relay no credential (it keeps only the origin of `collab.relayUrl`), so a room id still lets anyone join as a guest; see SECURITY.md.
- Pairing now waits for **Codes match** on the phone. The computer shows the verification code and pairs nothing until you tap it: the server issues the machine's token, and the machine trusts the phone, only then, and the machine checks that the confirmation came from the phone under the pairing code. Cancel on the phone, or no answer within 5 minutes of the claim, leaves no token on the server and nothing trusted on the machine; a cancelled `omp-remote pair` keeps the machine's current token. Before, the terminal said "Paired" while the phone still showed the codes, and a rejected pairing left the machine on the server. `omp-remote run` shows a fresh code after a cancel. A phone app too old to confirm is refused at once with "update the app" in the terminal; a current phone pairs an older host-agent too, which shows its code only after you confirm; a current host-agent refuses a server too old to wait for the confirmation. Deploy order: aggregator, then web, then the host-agents.
- `omp-remote install` runs the host-agent from a release of the committed HEAD, not from the working tree. It refuses a checkout with uncommitted changes (`--force` installs the commit and lists what it leaves out), builds `<state dir>/releases/<commit>/` (a detached git worktree with its own `bun install`, the bridge built from it, and the web app on a server with no `webRoot`), and points the Windows supervisor or the systemd unit at it. Editing or switching branches in the checkout no longer changes what the service runs at its next restart. Install writes the new files before it stops the old service; if the new one does not start, or does not connect to the server within the health wait, it restores the previous supervisor or unit, release and bridge and starts the old service again. It keeps the 3 newest releases and the previous one. `uninstall` removes them. A release is a full `node_modules`.
- The host-agent's build is the last commit that changed what it runs (`packages`, `apps/cli`, `apps/aggregator`, `package.json`, `bun.lock`), fixed when its release is built. The web app carries the same stamp for comparison, so About no longer says "Build differs" after a commit that changed only docs or the web app. Deploy the web for the new comparison; an older web compares against its own build id.
- The bridge takes the terminal's focus from [`@mystravil/omp-session-core`](https://github.com/MYSTRAVIL/omp-session-core), a library other omp extensions can bundle too. One copy per omp process asks the terminal for focus reports and publishes them on omp's extension bus (`terminal-focus`) for every extension, so extensions that bundle it no longer compete for the reports. Desk-seen works as before. Deploy: install this bridge (`omp-remote install`) before another extension that bundles the core; an older bridge and the core would both take the reports out of the terminal's input.
- Long conversations open faster. The phone draws only the newest 300 messages and tool cards of a session, with a "Show earlier" button above them that draws 300 more each tap and keeps your place on screen. New messages never push drawn ones out while you read further up; once you are back at the bottom, a view grown past 600 drops the oldest again. Search still covers the whole conversation: typing a query draws all of it first. In Chromium, opening a 2000-entry conversation went from 138 ms to 23 ms, and each streamed update from 3.2 ms to 0.6 ms.

### Fixed

- Search no longer says "No matches" before it has searched. Typing waits 150 ms before the search runs, and for that moment the count said "No matches" (or, after an edit, kept the last query's count). The count now stays empty until the search for what you typed has run, and Older and Newer stay off meanwhile. Deploy: web.
- An opened session no longer invites you to send a message before the app knows it is empty. Opened while its history was still on its way, a session could show "Ready when you are.", then "Loading conversation…", then the conversation. The invitation now shows once the machine's replay has ended, for a session started after that while the link stayed up, and at once for a session you started from this device. Until then the conversation stays blank, and "Loading conversation…" appears only if the wait passes 300 ms; once it shows, it stays at least 400 ms, so a history that lands just after the 300 ms does not flash it. A session that read empty keeps its invitation while the app reconnects. Deploy: web.
- A machine that comes back online no longer reads "No live sessions." before its list arrives. Back on the relay, it kept its old list as current until it sent a new one, so the session list could say "No live sessions." or show its old rows without "Updating…". It now syncs as a newly listed machine does: "Syncing sessions…" with no rows, "Updating…" beside its name with rows. On a desktop, the landing beside the list said "No live sessions on 1 machine." while any machine's list was on its way; it now says "Syncing sessions…" there too. Deploy: web.
- Usage no longer says "No usage yet" before your machines have reported. On a fresh load it said so until the first machine's reading arrived. Readings this device kept from earlier still show at once. With none kept, the dialog shows placeholder meters (from 300 ms into the wait, then for at least 400 ms) until a machine reports, and says "No usage yet" only once every machine online has reported no account, or when no machine is online. Deploy: web.
- The model chip no longer shows a stand-in before a session's model list arrives. Until the list came, it showed the model's id as the host reported it, or nothing, and then switched to the model's name. It now shows nothing, then a placeholder bar if the wait passes 300 ms, until the list arrives; a session whose machine has no list for it shows the model's id as before. While its machine reconnects, a session keeps its last list. The Model and effort sheet no longer says "0 configured" or "No models available" while the list is on its way, and New session and Settings > New sessions no longer say "This device has no model list for this machine yet" until the machine has confirmed it has none. Deploy: web.
- The connection dot no longer flickers to "Checking connection…" when you send. A send over a link that has been quiet waits for the link to answer, about one round trip, and the dot said so each time. It now says so only if the wait passes 300 ms, and then for at least 400 ms. Reconnecting, Offline and the other states still show at once. Deploy: web.
- Android: notifications no longer get stuck. While the app was open, and whenever a session stopped waiting, the service worker showed a silent notification and closed it at once. On Android the close reached the system before the notification did, so the notification stayed, and Chrome had already forgotten it. Opening its session in the app left it in place, a tap on it did nothing, and the "No longer waiting" ones piled up until you swiped them away. The silent notification now stays until the push is handled and closes about 3 seconds later. If Chrome stops the worker first, the next push or the app coming on screen closes it. A silent notification less than a second old is left for the push that showed it, so when two pushes arrive about 3 seconds apart, the first one's cleanup cannot close the second one's before Android has drawn it. Because a notification is now showing when Chrome checks each push, no clear spends Chrome's background-push budget, so the daily cap of 5 such clears and the "No longer waiting" notification it brought back are gone. Deploy: web.
- A tap on the notification of the session already open no longer shows the session list for a few seconds before returning to that session. That happened when the app came back from the background and its session list was still syncing. Deploy: web.
- A click outside Settings closes it, as it does Usage. Settings used Hardpoint's full-screen dialog, which ignores clicks outside so that typed input is not lost by accident. Most settings apply at once, so only a half-typed pairing code or password is lost to such a click. Escape and the close button work as before, and on a phone Settings fills the screen, so nothing changes there. Deploy: web.
- On a desktop, the session view's rows share one left edge and one right edge. The jobs strip started 12 px from the pane's left edge, the messages and the composer 20 px, and the header's title 32 px. From 900 px wide, the conversation, the jobs strip, the composer and a subagent's message bar now take the header's 32 px insets on both sides. The conversation gives back the width of its scrollbar on the right, so with a classic scrollbar your messages still end where the composer does. Phones and narrower windows keep their insets. Deploy: web.
- The desktop session list no longer shifts sideways when its scrollbar comes or goes, for example when a machine group folds. Its scrollbar's room is now kept on both sides, so the list stays centred. With overlay scrollbars (phones, macOS) nothing changes. The filter box also no longer sits on the line under the header: it starts 16 px below it, as on a phone. Deploy: web.
- The search row lines up with the session header. It had margins of its own (12 px on the left, 8 px on the right at every width), so opening search showed a row that matched neither the header nor the conversation: on a desktop its field started 20 px left of the title, and Close sat 24 px right of Session options. The row now takes the header's side insets (6 px on a phone, 32 px on a desktop), so its field starts where the header's content does and Close sits under Session options. Deploy: web.
- A question in several parts moves on in place. omp asks each part as its own request, and the next one reaches the phone a round trip after an answer. Until then the answered card vanished, the conversation dropped by the card's height, and a moment later the next card pushed it back up; "N to answer" and the composer's "Queues behind the question…" blinked with it. The answered card now keeps its place, faded, with "Sent." beside Send, until the next part fades in there. It goes when the session moves on, ends, or after 3 seconds. Deploy: web.
- Typing in the composer no longer scrolls the conversation up. With a draft of two lines or more, each keystroke moved a reader at the newest message up by the draft's extra lines, and again after they pulled back to the end. The composer measured its text box by shrinking it to one line for a moment; the conversation above grew for that moment, and the browser moved the reader up to its new end. The text box now keeps its room while it is measured. A reader scrolled up still keeps their place. Deploy: web.
- The Usage dialog shows new numbers as they arrive. Before, it kept the numbers, the "Out of date" flag and the machine names from its first open until the app restarted. It now redraws on each usage report, on a machine rename, and each minute while it is open, and opening it again shows the newest reading. Deploy: web.
- A Collab session whose host drops the host-agent for falling behind keeps reaching the phone. omp 18.18.7+ then discards what it owed the host-agent and ignores what it sends until it says hello again; the host-agent ignored that notice, so the phone missed questions and its answers and Stop vanished. It now says hello again on the same connection (at most 3 times in 5 minutes, as omp's own guest does; past that it leaves the room and comes back once the budget allows), shows the session's snapshot on the rows the phone already has, and sends again the answers omp has not taken and a Stop pressed within its 10 seconds. Answers in flight when the room connection closes now go again too. Deploy: the host-agent.
- omp 18.18.9+ marks every permission it asks a Collab guest (`approval: true`), and the host-agent now reads that mark. A `cfg://` settings change reaches the phone as an approval with omp's own choices (Always for this session, Allow once, Deny); the auto-QA consent stays a Yes/No question. A form's select field is no longer mistaken for a tool approval. An older omp's tool approvals are still recognised by their "Allow tool:" title. Deploy: the host-agent.
- A message omp drops before it begins a turn now shows as "not delivered" on the phone, with omp's reason, and Resend sends it again. omp drops a message when an abort lands as it arrives (Esc at the computer) or the session is over its cost cap. Before, the message kept waiting to be taken in and only the computer showed an error. Any other refusal of the message by omp (no model or credential) says so too. Needs omp 18.18.2 or later, the first to tell the extension; with an older omp nothing changes. Deploy: bridge (`omp-remote install`, then new omp sessions); the host-agent and the web stay as they are.
- Sessions started from the phone in the terminal run the omp that `agent.ompBin` names, and so does the check for a session another omp holds before Continue. Before, both ran `omp` from PATH whatever `agent.ompBin` said. Deploy: the host-agent.
- Pulsing sessions in the list no longer cover New session, Usage and Settings when you scroll. Green, amber and red rows now pass under the rail's footer like other rows.
- Back in the New session model picker no longer starts a session. Escape in a machine's rename or forget step backs out of that step only. Past sessions' Retry, All projects and rows are off while a session starts, and closing New session closes Past sessions. The re-pair, push, update and stale-tap notices no longer fade on their own when they need an answer: they stay until you dismiss them or they are replaced.
- Session titles no longer start with an empty box. omp prefixes titles with a Nerd Font icon the phone has no font for; the app and the host-agent now drop such private-use glyphs, and the whitespace they leave, from every title (list, session header, recently ended, past sessions, notifications). Deploy order: web and host-agent in either order; a notification from a host-agent that predates this is cleaned in the app.
- A reconnect sends only each session's newest messages (up to 100 rows or about 64 KB) instead of its whole retained history, so a phone with many long sessions no longer pulls megabytes on every reconnect, or loops on a relay that closes it for backlog. It reaches further back when needed to include every message you sent from the phone in the last hour, so a message the session took in is never marked "not delivered". "Load earlier messages" at the top of a conversation fetches older rows from the host a batch at a time, keeping your place. An older app sees only the newest rows. Deploy order: web first, then the host-agent.
- A session that waits on an approval or question pulses amber in the list while it still streams. Before, the pulse was hidden for a streaming session.
- A paired machine that is off when you open the app stays in the list as "Offline · last seen …" with its last sessions, and New session works. Before, it vanished and the app asked you to pair. "Pair a machine" shows only when nothing is paired.
- A start or resume the host refuses says why (no such session, bad folder, no terminal, launch failed) with the host's own detail, and offers Try again, which reopens New session with the same choices. A session that registers after the 60 second deadline still opens from that screen.
- Sign out (not an expired sign-in) unsubscribes this device from push, clears the notification keys the service worker holds, and closes notifications still showing, so session titles no longer reach the lock screen of a signed-out phone.
- The About page and the sending, answering and starting statuses no longer mention a passkey check; sign-in is the only check.
- A reload returns to the session that was open, once its machine lists it.
- Tapping a notification for a machine that is offline, or not paired on this device, says so.
- Settings and Usage stay in the rail beside an open session on a wide screen, and Settings no longer closes each time the session redraws.
- Pairing: the first-run and Settings text say to run `omp-remote join <address>` on the computer; the empty state's button scrolls to the code field; a pairing says which machine paired and clears the code field; a failed code says whether it expired, was rate limited, or could not reach the server.
- An open app learns about a new web build the moment it is deployed. The server reads the build from `version.json` in its `webRoot` (`deploy:web` writes it last, after `sw.js`). It tells every open app that build when the app connects, and again as soon as a deploy changes it: it watches the files, with no polling. An app on another build fetches the new service worker, and the usual rules decide from there: an app you are using shows Update now. The hourly check on resume is gone. A setup where nginx serves the web app should point `server.webRoot` at the same directory (see `docs/omp-remote/PUBLIC-SERVER.md`). Apps from before this change ignore the message, so each needs one reopen to get onto the new build. Plain-HTTP setups have no service worker and still need a reload. Deploy: web and aggregator, in either order.
- A notification survives a host-agent restart. The host-agent keeps what it last sent the phone for each session in `notify-state.json` (owner-only, in its state directory) and loads it on start: a notification pushed before the restart closes once you answer the session or it moves on, and a wait still held back while you were at the machine is pushed once you have been away long enough. A session that does not reconnect within 2 minutes of the restart is taken as gone and its notification closed, and so is a question the session no longer asks within that time (you answered it at the computer); a question held back is pushed only once the session asks it again. A turn that ends after a restart is pushed even when its reply began before it. The file keeps one record per waiting session; a gone session's record is dropped after a day.
- A Collab session's "your turn" notification is no longer pushed again, or closed, each time the host-agent rejoins the session's room.
- A Stop or an answer that never reaches a Collab session now says so. The host holds them while it rejoins the session's room; a Stop still held after 10 seconds, or an answer after a minute, is dropped, and the session shows "Stop didn't reach the session" or "Your answer didn't reach the session". Before, they vanished without a word. A phone on an older web build shows nothing for them, as before. A held answer reaches the session whole: typed text and several picked choices are no longer cut to the first choice or lost, and the question is not asked on the phone a second time. A question whose answer was dropped is asked again.
- A session opened from its notification stays read. The phone now keeps on the device which waits you have opened, so a reload (a tapped notification often reloads into a new build) no longer flags the session again.
- The orb shows only while the agent works. A finished, idle or waiting session shows no orb; before, it kept an animated "Thinking…" or "Listening…" orb that looked like the agent was still running. The row pulse still marks a finished turn or a question.
- A tool call that runs on as a background job (an async or auto-backgrounded `bash` or `eval`, an async `task`) shows the job's output in its card while the job runs, with the status "running", and then the job's outcome: "done", "error" or "cancelled". Before, the card kept the "Backgrounded as job …" return and never showed what the job printed or how it ended. If the session ends while the job still reports, the card shows "interrupted". Collab sessions on omp 18.10.2 and later.
- The session header keeps its title on a phone. The "N to answer" button now sits on its own row below the title, and End session moved into the Session options menu, so the title no longer shrinks to a few pixels.
- Interrupt is a button beside Send while a turn runs, and a chevron on Send opens Steer, Aside and Recent; the long press still works. Interrupt and the composer stay usable while a question waits: a message you send then queues. A question that omp lets you hand back (it offers "Chat about this") has a Skip button, which answers with that choice so the turn keeps running. A question with no such choice, such as a plan review, has no Skip.
- A photo that fails to upload says why on its thumbnail (too large, timed out, no link) with a Retry, and holds Send until it is retried or removed. Before, the message went out without the photo. Send also waits while a photo uploads. The remove button on a photo is a 44 px tap target.
- Attach says so when the current model cannot read images, and the model list marks such models "Text only".
- Model, effort, fast mode and Compact show a waiting state until the session reports the change, and say so if the host refuses it, cannot be reached, or never answers. Compact asks for confirmation first. The model chip and fast mode are disabled once a session has ended.
- The composer's note about the last send, interrupt or tap clears when you type or when the session's state moves on.
- A message that cannot be resent says why in its bubble, not only in a tooltip. Choices the phone cannot send in an approval card look off, marked "terminal only".
- The model picker has a search box over a long Models list.
- A session that ended can be found again for a day. Each machine's list has a folded "Recently ended" group (the last 10) that opens the session's ended view with Continue, also after a reload. A session counts as ended when it says goodbye or when its machine's list no longer has it. A session omp moved to a new id is not listed. The notification toast for an ended session has an Open action. The group is kept on the device only for a remembered sign-in and goes with Sign out.
- Past sessions in New session no longer say "Loading past sessions…" for ever. After 10 seconds without an answer it says "No answer from this machine" and offers Retry; an answer that comes late still lists. Each row shows the title and its last-active time.
- On a device with no saved push choice whose automatic registration did not take, the first sign-in offers "Get a notification when a session needs you?" once, with Turn on (asks for permission from the tap) and Not now (saves push as off). A device with a saved choice, or already registered, is not offered anything.
- A filter box above the session list once more than 8 sessions are listed. It matches title, project and machine name, and also the recently ended sessions.
- Settings starts with links to its sections.
- "Unreachable" rows say what it means and what to do: restart that omp session, or run /collab in it.
- Sign out asks for confirmation first.
- A sign-in that renews while the app dials no longer signs you out about 30 seconds later. The relay now moves a socket dialled with a just-renewed token onto the renewed sign-in, and the app redials, instead of signing out, when the relay says "expired" after a renewal landed.
- `omp-remote run` no longer refuses to start when rebuilding a stale web app fails (for example after a `git pull`): it warns and serves the build it has. `omp-remote install` and a first run with no build still stop on a failed build.
- `omp-remote doctor` warns, instead of failing, when this machine cannot reach `server.publicUrl`, as with no NAT loopback or split DNS. A warning no longer holds up `omp-remote install`'s wait for a healthy service.
- "Load earlier messages" on a long conversation draws the rows it fetched; before, with more than 300 rows held, they sat behind "Show earlier".
- On a wide window the message-actions menu opens aligned to the Send button's right edge instead of hanging past the composer, and the conversation no longer scrolls past its bounds because of off-screen labels.
- A message the machine refused stays "not delivered" with Resend when you later type the same text at the computer. Before, the computer's message took over the phone's bubble and Resend went away.
- "Load earlier messages", images and "Show full output" work again after a host-agent restart while the phone stays connected. Before, a fetch in flight when the agent restarted stayed stuck until the app reconnected, and one stuck image held back every other image of the session.
- With no machine paired, the first screen says to enter the code `omp-remote run` shows on the computer, and to run `omp-remote join <address>` on another computer. Before, it told the host to run `join`, which refuses there.
- The "Paired <machine>" message goes once that machine's sessions are listed or you open a session, instead of staying over the composer.
- Sign out (not an expired sign-in) also clears the recent prompts, composer drafts and project folders this browser kept.
- The server answers 404 for a missing `/assets/` or `/fonts/` file instead of the app page, so a tab left open across a deploy never loads the page as a script.
- A photo or video upload cut by a dropped connection finishes after the reconnect, sending only the pieces the machine had not confirmed. Before, it failed after 45 seconds and the retry started from zero (up to 256 MB for a video). A failed or cancelled upload tells the machine, which frees the partial file at once. Needs the new bridge (`omp-remote install`, then new omp sessions); an older bridge still fails such an upload after 45 seconds.
- The bridge keeps events (attention, refusals, upload answers, images) when its queue fills while the host-agent is down. It drops replies, tool cards and state first, which the reconnect rebuilds. Before, a long streamed reply could push those events out.
- Stop, an approval answer, a model or effort change, Compact and the other controls now wait for the machine to confirm them. A control sent into a link that had just died (a lift, a Wi-Fi to mobile handover) is sent again after the reconnect, and the machine acts on it once. "Interrupt sent" shows, and an approval card closes, only once the machine confirms; if it cannot confirm in time the app says the Stop or answer was not delivered and keeps your answer. A Stop is never sent later than 10 seconds after you tap it, so it cannot stop the next turn. Needs a new web and a new host-agent; with an older host-agent the app behaves as before.
- An app update no longer reloads the page while a message, control or upload is still on its way or a sent message is not yet confirmed. It offers the reload instead. Before, the reload threw away a message waiting for the connection without saying so.
- A message waiting for the connection says "waiting for connection…" instead of "Queued…", which now means only that the session queued it behind the running turn. The connection dot says "Checking connection…" while a control waits for the link or its confirmation is late.
- A message the host-agent handed to a session whose omp then closed before taking it in is marked "not delivered", and Resend sends it. Before, it stayed queued and a Resend within the hour was ignored.
- A sign-in revoked while the server was down no longer leaves the app on "Reconnecting…": it checks the sign-in again each time the reconnect delay reaches its cap.
- `omp-remote doctor` no longer warns that a busy agent never connected, or skips the build check, once the service log has grown. The host-agent writes `agent-status.json` in its state directory (pid, build, version, uplink state, since when) on every uplink change, and doctor reads that; it falls back to the log only when the file is missing. `install`'s health check needs that file to say the new agent is connected.
- A host-agent that cannot start says why: `host-agent failed to start` now carries the error (secrets removed), and on Windows a malformed `OMP_REMOTE_IPC_PATH` is refused with the shape it needs (`\\.\pipe\<name>`).
- `config.json` is checked for typos. An unknown key (`publicURL`, `trustproxy`, `ompbin`) is an error that names the key and the closest valid one; before, it was dropped without a word and the default applied. A `server.publicUrl` that is not `https://` says so, and a JSON syntax error includes the parser's message.
- `omp-remote join --force` refuses to replace the config of a machine that sets up a server, which it used to rewrite as agent-only, dropping the server. To recover a revoked machine, run `omp-remote pair` (the docs said `join`).
- `omp-remote pair` and the docs say that pairing a phone replaces the phone the machine served before, and that the agent needs a restart afterwards. One phone is served per machine.
- Common failures say what to do: a port already in use (the service may be running; `omp-remote uninstall` stops it), a second host-agent on the same computer, and a server that cannot be reached (`join` and `pair`). `join 192.168.1.20:8788` says to include `http://`.
- `omp-remote --help` and `--version` run in a folder that has a `.env`. The `.env` guard now refuses only a file that sets something that moves omp-remote's state or paths, its proxy or TLS settings (`OMP_REMOTE_*`, `HOME`, `PATH`, `*_PROXY`, `NODE_*` and similar); an ordinary project `.env` no longer blocks `doctor` or `pair`.
- `omp-remote install` on a server-only config no longer installs the omp bridge. `omp-remote init --role server` no longer asks for a machine name. The terminal says "verification code", as the app does, where it said "SAS". The README and `docs/SELF-HOSTING.md` name the omp version floor (18.1.20) and the features that need newer omp, and list `server.trustProxy`.
- Tapping a session's notification on Android opens that session. Android could bring the app forward without the session the tap named: it may reuse the app's existing window without loading the address the tap opened, or deliver the tap to a page it had already discarded. The service worker now also stores the tapped session, and the app opens it when it loads or comes on screen, within two minutes of the tap.
- The spinner on the "Starting session" screen turns smoothly. Every update redrew it from scratch, which restarted its animation many times a second.
- Subagents of an omp session run without a session file (`omp --no-session`) no longer show up on the phone as extra sessions. The bridge now asks omp whether a session is a subagent (`ctx.agent`, omp 18.3.2 and later) instead of guessing from where its session file lives, which missed these because omp stores them in a temp folder. With older omp the bridge still guesses from the file location.
- A session resumed from the phone while another omp on the host still has it open stays open on the phone after your prompts. Since omp 18.4.9, the resumed omp leaves the session file to the other process and, from its first write on, saves under a new session id. The bridge announced the old id until the next prompt and then registered the new id as a separate session, so the phone showed the open session as ended and listed another one beside it. The bridge now registers again as soon as omp moves and names the id it moved from, and the phone switches the open session to the new id. With Collab (`OMP_REMOTE_MODE=collab`), omp 18.6.3 leaves its room on the old id, so the moved session shows as unreachable until that omp hosts a new room (`/collab` at its terminal, or a restart).
- Tool cards no longer stay "running" forever. A card ends as "interrupted" when its session ends, when the session comes back in a new process, or when omp finishes a run without ending the call. A call that ended stays ended: a repeated or late update no longer reopens its card or its row in the running-work strip.
- Tool output on the phone no longer shows terminal color codes such as `[1;31m` as text. The host strips terminal escape sequences from card titles and previews.

## [0.4.0] - 2026-09-27

### Changed

- A session's notification now simply disappears once the session is answered at the desk, as a native app's would. Chrome shows its own "This site has been updated in the background" notification after too many pushes that leave nothing showing, so after five such removals in 24 hours the phone falls back to leaving one that says the session no longer waits. Removals while another notification is showing or the app is open don't count toward the five.

### Fixed

- Replies no longer show twice (#19, from #20 by @Errnolink). omp sends one more update after a reply ends, repeating its text, and the phone opened a second row for it. The host now drops that repeat, in the IPC bridge feed and in Collab mode alike; a new reply that shares the millisecond still gets its own row.
- The `ask` tool works on providers that validate tool schemas strictly (from #21 by @Errnolink). Its `options` array declared no item type, so such providers refused the whole tool list. It now declares options as omp's own `ask` does: objects with a `label` and an optional `description` and `preview`.
- A notification reading only "omp-remote / A session needs your attention" no longer appears after you swiped a session's notification away and the session was answered at the desk. A push that should show nothing still has to show a notification for a moment, and on Android that one could stay. It now says the session no longer waits, and a push that arrives while the app is open shows that session's own notification. Swiping a session's notification away now tells its machine (the next time the app is open and connected), so the machine sends no clear for it.
- A machine whose config names a paired phone serves that phone again, even when another phone was paired after it (#14). Since 0.3.0 the machine always served the newest paired phone, so a phone that kept an earlier pairing got "no longer paired" and its commands failed. The newest paired phone is served only when `agent.phoneId` is unset or names a phone that is no longer paired, which the agent logs and `omp-remote doctor` warns about. For a named phone paired before the newest, `doctor` shows a note and no longer tells you to switch to the newest. If your phone says it is no longer paired after updating, pair it again with `omp-remote pair`.
- A session resumed from the phone ("Continue") no longer disappears from the phone's list when the old omp process shuts down after the resumed one has started (#13). The old process's goodbye removed the session the new one had just registered, so its transcript was gone from the phone and interrupts and model changes failed until the session restarted. Only the session's current bridge can now end it, and a question the old process asked is no longer shown again.
- The model picker stays filled after the phone reconnects to a long session (#14). The host keeps the last 1000 messages and tool cards of a session to send a reconnecting phone, and past that it could drop the session's model catalog, footer and job list instead of an old message. Those are now always kept, and the limit counts only messages and tool cards.
- A steer, Stop or other command sent from the phone just after it comes back from the background is no longer lost without a trace (#17). While the app slept, the relay could close its connection without the phone noticing, and the command went into that dead connection. The phone now sends a command at once only over a connection it knows is live. Otherwise it holds the command, checks the connection (reconnecting at once if it is dead), and sends it, once, when the machine answers again, even if the machine restarted meanwhile. A command still held after a minute is dropped, and a prompt dropped this way shows "not delivered". A Stop is dropped after 10 seconds, so it cannot stop a turn that began since; the composer then says the interrupt was not sent. An answer to a question stays on "Sending…" until it has actually gone.
- Tool cards on the phone open to something (#15). Every card is titled by what the call does (its stated intent, else its command, path, pattern or query), and opens to that argument in full and, once the call returns, the first 30 lines of its output. An error ends as "error". This holds live, after a reconnect and after a host-agent restart, whether the session runs over the bridge feed or Collab.
- Photos show in the transcript (#18). A photo you send shows in your message at once and stays one picture when the machine confirms it. Images a tool returns (a screenshot, an image it read) show under its card. Both work over the bridge feed and Collab. Collab cuts anything over 1 MiB on its way to the host, so there a larger photo shows "[image unavailable]" on other devices and after a reload, rather than a broken image that never loaded; the phone that sent it keeps its own copy.
- A session started from the phone with "Always ask" or "Write mode" asks you for tool approvals on the phone, not only in the terminal on the host (#16). Before, it waited on a prompt in that terminal and the phone never saw it, unless the host runs Collab (`OMP_REMOTE_MODE=collab`), whose prompt already reached the phone and is unchanged. The bridge now asks the phone and the terminal at once and takes the first answer; the other prompt closes. A prompt answered at neither waits instead of failing after 30 seconds. The modes mean what omp's `--approval-mode` means: "Always ask" asks before anything that edits files or runs code, "Write mode" only before code runs, and the spawn form now says so. Reinstall with `omp-remote install` so the bridge and the host-agent update together: an omp whose bridge is older refuses the new `--omp-remote-approval` flag and the spawned session does not start, rather than running without approvals.

## [0.3.0] - 2026-09-27

### Added

- **App badge.** The installed app's icon shows how many sessions wait on you.
- **Notification detail.** Settings > Notifications chooses per device what a notification shows: Private (only that something needs you), Session (which session and why), or Preview (also the question or last reply, the default).
- **Take photo / Choose existing.** The composer's attach button offers the camera and the photo library separately.

### Changed

- Attached photos are prepared on the phone before upload. JPEGs are re-encoded, which drops EXIF and GPS data. Images over 2576 px on the long edge (the current Claude input limit) are scaled down. Smaller PNG and WebP images, such as screenshots, are sent unchanged.
- Tapping a notification for a session that has ended stays on the home view and says so, and a tap waits for the session list to sync before it opens anything.
- The host now remembers when a session started waiting for your turn and replays it, so a phone that opens cold or reloads still colors that session as waiting. Sessions fed by the IPC bridge now forward "your turn" to the phone at all.
- The session list shows only machines and projects with a session. A machine with none is left out (New session still lists every online machine), and when nothing is running the list says so once.
- A headless omp run (`omp -p`, rpc) its host cannot reach is no longer listed as "Unreachable". The bridge now marks such sessions headless. An interactive session its host cannot reach is still listed as "Unreachable".
- Images attached in the composer show above the text input.

### Fixed

- Restarting the host service no longer leaves live sessions half-empty on the phone (#11). Whenever an omp session's bridge reconnects to the host, it re-sends what the host lost: the model catalog (the picker showed "No models available" until the model changed) and the job list, and for a session the IPC bridge feeds also the footer, any question still waiting for an answer and the recent transcript (up to 200 messages and tool cards), so a phone opened after the restart shows the earlier messages. A Collab session gets its transcript, footer and questions back from its room, as before. omp sessions pick this up once they load the updated bridge (restart them once).
- Notifications without content ("This site has been updated in the background") no longer appear after a session is answered at the desk. Chrome shows its own notification when a push leaves none of the app's notifications showing, so clearing the last one now replaces it, silently, with one saying the session no longer waits. The phone also tells the machine when you have a session on screen, so the machine sends no clear for a notification already gone.
- Tapping a notification opens its session even when the app reloads into a new deploy right after, which the tap's own navigation often triggers. The open session also stays open across that reload. A tap that brings a backgrounded app forward checks the connection first, so a session started while the app was in the background no longer reads as ended.
- Steering a running session from the phone is reliable (#8). A steer or queued prompt waits at the bottom of the transcript until omp takes it in, then sits where omp took it in, so each answer appears under the prompt it answers, the same after a reload. A reply that keeps streaming after a steer moves below it. Each prompt carries an id the host names on the message omp makes of it, so a prompt that was taken in no longer stays "steering in…", and one that never reached the host (lost with a dropped link, refused, or still waiting when the session ended) shows "not delivered". Replies on a session the IPC bridge feeds now finish streaming, and two replies can no longer share a row; on a Collab session a reconnect no longer doubles or overwrites replies. The bridge part needs omp sessions to load the updated bridge (restart them once).
- A pairing interrupted at the wrong moment no longer leaves phone commands failing silently for good (#6). Pairing now saves the phone as the one the machine serves right after it trusts it, before it reports success. An install that already diverged heals at start: the agent serves the newest paired phone, logs `uplink_phone_diverged`, and `omp-remote doctor` warns when `agent.phoneId` names another phone.
- A phone the machine no longer serves (another phone was paired since) is told so instead of hearing nothing (#7). The machine answers the lines it cannot open with a clear notice to that phone, which names no key, session or content and is sent once per phone connection. The session list then shows "This phone is no longer paired with <machine>" with a Re-pair button until a sealed exchange with that machine succeeds again.

## [0.2.0] - 2026-09-26

### Fixed

- Prompts sent from the phone settle into the transcript instead of staying
  "steering in…" or "queued…" forever on a session the bridge feeds directly
  (no Collab room). The bridge now sends each user message once omp takes it
  in, so prompts typed at the desk show on the phone too (#2).
- A reasoning model no longer floods the phone with an empty message frame per
  thinking step on a bridge-fed session, and each reply keeps its own
  transcript row instead of overwriting the previous one (#3).
- omp subagents (the sessions the `task` tool spawns) no longer show up on the
  phone as extra "Unreachable" sessions. The bridge still loads into them but
  does not announce them; they stay part of their parent's run.
- `omp-remote init` no longer fails with `EFAULT` on Windows when the username
  equals the computer name. Secret files are granted to `DOMAIN\user`, not the
  bare name, which `icacls` read as the machine and turned into an empty
  `CHEF\` principal that locked the owner out. `doctor` and `install` check and
  name the same account (#1).
- `omp-remote run` no longer exits when nobody enters the pairing code in time.
  It shows a fresh code and QR and keeps the server running. `omp-remote pair`
  still exits non-zero on a timeout (#5).
- Reopening the app no longer shows a machine as "0 sessions" while its list
  is on the way. Until the machine's list arrives, and while the app checks the
  link after coming back to the foreground, the machine shows "Syncing
  sessions…". A connection attempt left over from before the app went to the
  background is retried at once (#4).
- A machine with no live sessions explains that only omp sessions started
  after the bridge was installed show there, and points to New session › Past
  sessions (#4).
- `omp-remote install` lists the same labelled URLs as `run` instead of a
  `localhost` URL, which the app opens in local dev mode and cannot sign in
  on. Both list a loopback URL only when nothing else reaches the server, and
  label it as opening in dev mode.

### Security

- The `omp-remote` CLI refuses to start when Bun has loaded a `.env` file from
  the working directory, so a checkout's `.env` cannot move the state dir or
  change proxy or TLS settings. The root `omp-remote` script runs Bun with
  `--no-env-file`, and the compiled server binary no longer autoloads `.env`
  or `bunfig.toml`.
- `pairing.json`, which holds the host's long-term secret key, is written
  atomically and owner-only on Windows too, like the other secrets. `doctor`
  checks its permissions. A `pairing.json` that exists but cannot be read or
  parsed now stops the agent instead of being replaced with a new identity.
- The server sends a Content-Security-Policy with the phone app: scripts,
  styles and fonts only from the app's own files (no inline script or `eval`;
  libsodium may compile its wasm), images also from `data:` and `blob:`,
  connections to the server and WebSockets, and `frame-ancestors 'none'`.
  Every app response also carries `X-Content-Type-Options: nosniff`. The app
  turns off Zod's `eval` probe so it runs cleanly under that policy.
- Open phone sockets end when their sign-in does. The aggregator rechecks every
  open `/client` socket every 30 seconds and closes it (4401, so the phone
  signs out) once its token has expired, or once the password was changed with
  `omp-remote passwd` for a password session. Before, such a socket stayed
  attached until it dropped.
- One client can no longer lock password sign-in and password step-ups for
  everyone. The failure budget shared by all clients used to grow until a
  correct password reset it, so about 21 wrong passwords, then one each time
  the lock lifted, kept everyone out. It now drains one failure every 30
  seconds, so its lock lasts seconds and clears once guessing stops. Long
  lockouts apply only to the guessing client's own address. Tries with no
  client address (behind a proxy that is not trusted) spend only the shared
  budget.
- A flood of login options or pairing registrations can no longer lock others
  out of passkey sign-in, passkey step-ups, enrolment or pairing. When every
  pending slot is held, a new request now displaces the oldest pending login
  or unclaimed pairing of whichever client holds the most, instead of being
  refused. Requests with no client address (behind a proxy that is not
  trusted) count as one client. Enrolments, step-ups, claimed pairings and
  renewals by a host holding its machine token never give way.
- A re-pair no longer replaces a machine's token when the phone claims it. The
  new token works beside the old one, and replaces it (closing the old token's
  `/agent` sockets) only when the host, having verified the phone, first dials
  with it. A claim the host rejects, or one made by someone who learned the
  rendezvous id, no longer knocks the machine offline.
- A pairing link (`#pair=`) quoted in a transcript renders as plain text, so one
  tap on model or tool output can no longer open the pairing prompt. `SECURITY.md`
  now lists the pairing and session-token limits that remain, with mitigations.

## [0.1.0] - 2026-09-25

### Added

- Local-network hosting. One home machine runs the server and its agent in one
  process on plain HTTP port 8788. The phone reaches it over the LAN, Tailscale
  or WireGuard. No domain, certificate or VPS is needed.
- The `omp-remote` CLI: `init`, `run`, `join <url>`, `pair`, `passwd`, `doctor`,
  `install` and `uninstall`. Install it with `bun link` in `apps/cli`.
- One config file, `~/.omp-remote/config.json`, with `server` and `agent`
  sections. Secrets live beside it, owner-only.
- Password sign-in (argon2id, at least 12 characters, with a growing delay after
  repeated failures). It works beside passkeys. Passkeys need HTTPS and are added
  from Settings after a password sign-in. A passkey session can turn password
  sign-in off.
- Per-machine agent tokens, issued when the phone approves a pairing. Settings
  lists machines and can revoke one.
- Pairing links: `run`, `join` and `pair` print a QR code of `<url>/#pair=<code>`
  that opens the app with the code filled in.
- The server serves the phone app itself from `server.webRoot`.
- The phone app runs on plain HTTP. Settings says which features HTTP turns off.
- Docs: a local-network quickstart, optional HTTPS (Tailscale, Caddy, mkcert)
  and a public server guide (`docs/omp-remote/PUBLIC-SERVER.md`, formerly
  `DEPLOY.md`).
- Passkey management in Settings: list registered passkeys (created, last used)
  and revoke one. The last remaining passkey cannot be revoked.
- "Sign out everywhere": a server-side token epoch bump that invalidates every
  issued session token. Revoking and signing out everywhere need a fresh passkey
  check.
- "Keep me signed in" preference.
- Settings sections: Account, Machines (rename, forget on this device, last
  seen), Projects (hide/unhide, default project per machine), New sessions
  (default machine, model, effort, approval and send mode), Chat (auto-scroll,
  text size, timestamps, thinking and tool output expansion), Notifications,
  Appearance (theme, density) and About (build, update history, data
  protection, connection diagnostics).
- Inline new-session dialog with app-styled machine and project lists, project
  remove/hide, and a model picker fed by a per-machine model catalog cache.
- Connection banner for reconnecting and offline states; expired sign-ins go
  straight to the passkey login screen; sends to an offline machine keep the
  draft.
- "Jump to latest" button; chat stops auto-scrolling while you read history.
- Update notice after a service-worker update, with a reload prompt instead of
  an automatic reload when a draft is unsent.
- Cached session list painted on load, so rows keep their titles from the first
  frame.
- System notices (background job results, reminders) show as collapsed cards
  labelled by their kind, with a one-line preview; the body opens on tap.

### Changed

- All sealed downlink control frames (model, effort, compact, service tier,
  resource uploads) go through one router on both the hosted and loopback
  paths.
- An overflowing phone connection is closed with code 1013 so the phone
  resyncs, instead of frames being dropped silently. Sync replays pending
  interactions and announces media without sending it; the phone fetches media
  on demand.
- The bridge follows OMP session switches (`/new`, `/fork`, `/resume`).
- Overlays (image viewer, dialogs, pickers) close on back navigation.
- Deploy scripts read the target host and URL from the environment; no
  deployment-specific defaults are tracked.
- The server and agent read `config.json`. Only `OMP_REMOTE_STATE_DIR` and
  `OMP_REMOTE_IPC_PATH` remain as environment variables.
- `omp-remote install` replaces the install scripts. It registers
  `omp-remote run` to start at login and installs the bridge.
- Existing machines must re-join once with `omp-remote join <url>`.
- Opening a chat, or returning to one, always lands on its newest message and
  stays there while the transcript and images load, whatever the auto-scroll
  setting, until you scroll or touch the chat.

### Removed

- Environment-variable configuration for the server and agent,
  `packages/agent/.env` and `apps/aggregator/run-vps.sh`.
- The shared `OMP_REMOTE_AGENT_TOKEN`, the passkey enrollment secret
  (`OMP_REMOTE_ENROLL_SECRET`) and the migration flags
  `OMP_REMOTE_ACCEPT_INFRAME_AGENT_TOKEN`, `OMP_REMOTE_ACCEPT_LEGACY_IPC_TOKEN`
  and `OMP_REMOTE_TOKEN`.
- The `install:host`, `deploy:bridge` and `deploy:host` scripts.

### Fixed

- A failed spawn, an early collab send, or a rejected compaction no longer
  crashes the host-agent or the OMP session.
- Model, effort and compact controls and image uploads work over the hosted
  path.

### Security

- Adding a passkey requires a signed-in session and a fresh check, and is
  capped at 20 credentials. Login uses discoverable credentials, so login
  options no longer disclose credential IDs.
- The aggregator enforces endpoint roles: only authenticated `/client` sockets
  can list and attach; only `/agent` can register. Each machine's token is
  checked at upgrade and can register only that machine.
- Turning off password sign-in needs a passkey session, a fresh check and at
  least one passkey. Changing the password signs out every password session.
- The host-agent loopback control socket is off by default. When enabled it
  requires a per-install secret and an allowlisted `Origin`. Local IPC uses a
  per-install token and owner-only socket permissions.
- Windows spawns launch without `cmd.exe` parsing and validate the model and
  working directory.
- New push subscriptions must use https and an allowlisted push service host.
- Pending WebAuthn ceremonies and attach routes are bounded.
- The sealed channel rejects replayed frames. Each channel instance has a
  random epoch and a send counter, both authenticated with every frame. The
  phone binds its commands to the agent epoch it verified in a handshake, and
  each side refuses counters it has already seen. The phone PWA and the
  host-agent must be updated together: neither accepts the old envelope.

[Unreleased]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/MYSTRAVIL/omp-remote/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/MYSTRAVIL/omp-remote/releases/tag/v0.1.0
