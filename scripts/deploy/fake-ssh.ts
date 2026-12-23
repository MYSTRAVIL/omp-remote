/**
 * A stand-in for `ssh` in the deploy tests: it never connects anywhere. It
 * records the call, and answers like the box would.
 *
 *   bun fake-ssh.ts --log <file> [--fail upload|script] [--path <p>] <host> <command...>
 *
 * Each call appends one JSON line to <file>: its kind (`upload`, `script`, `rm`),
 * the command, and the file its stdin was saved to (<file>.<n>). `--fail` makes
 * that kind exit 1, as a broken link or a failing script does. `--path` is what an
 * upload answers instead of the file it made.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
let log = "";
let fail = "";
let answer = "";
while (argv[0]?.startsWith("--")) {
  const flag = argv.shift();
  const value = argv.shift() ?? "";
  if (flag === "--log") log = value;
  if (flag === "--fail") fail = value;
  if (flag === "--path") answer = value;
}
const [host, ...command] = argv;

const upload = /^f=\$\(mktemp \/tmp\/(omp-remote-[\w-]+)\./.exec(
  command[0] ?? "",
);
const kind = upload
  ? "upload"
  : command[0] === "bash"
    ? "script"
    : command[0] === "rm"
      ? "rm"
      : "other";

const stdin = new Uint8Array(await Bun.stdin.arrayBuffer());
let calls = 0;
try {
  calls = readFileSync(log, "utf8").split("\n").length - 1;
} catch {
  // The first call: no log yet.
}
const saved = `${log}.${calls}`;
writeFileSync(saved, stdin);
appendFileSync(
  log,
  `${JSON.stringify({ kind, host, command, stdin: saved })}\n`,
);

if (fail === kind) process.exit(1);
if (kind === "upload") console.log(answer || `/tmp/${upload?.[1]}.fake0001`);
if (kind === "script") console.log("DEPLOYED fake report");
