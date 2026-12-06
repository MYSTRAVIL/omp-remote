/**
 * Failures a user meets in normal use, said with a next step. Bun and the
 * agent report them as raw text or a code; the cause is nearly always one
 * of two things (the service already runs, or the server is not up).
 */
const KNOWN: ReadonlyArray<{
  match: RegExp;
  say: (found: RegExpExecArray) => string;
}> = [
  {
    match: /Failed to start server\. Is port (\d+) in use\?/,
    say: ([, port]) =>
      `port ${port} is already in use. If omp-remote is installed it is probably already running: \`omp-remote uninstall\` stops it. Otherwise another program holds the port; change server.listen.port in config.json`,
  },
  {
    match: /host-agent failed to start: ipc-endpoint-in-use/,
    say: () =>
      "another omp-remote host-agent already runs on this computer (the installed service, or another `omp-remote run`). Stop it first: `omp-remote uninstall` stops the service",
  },
  {
    match:
      /Unable to connect|ConnectionRefused|ECONNREFUSED|ENOTFOUND|fetch failed/,
    say: () =>
      "cannot connect to the server. Check the address, start the server there (`omp-remote run`), and allow it through that computer's firewall",
  },
];

/** `message` with a known raw failure replaced by one that says what to do; any other message is returned as is. */
export function actionable(message: string): string {
  for (const { match, say } of KNOWN) {
    const found = match.exec(message);
    if (found !== null) return say(found);
  }
  return message;
}
