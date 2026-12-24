import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "@omp-remote/config";
import { NoticeReason } from "@omp-remote/protocol";
import { type SecretOptions, stateDir } from "@omp-remote/protocol/ipc";
import { z } from "zod";
import { type AgentDiagnosticSink, noAgentDiagnostic } from "./diagnostics";

/** How long a gone session's record is kept for a clear the phone was never
 *  sent: past it, the next load drops it. */
export const GONE_KEEP_MS = 24 * 60 * 60 * 1000;

/** What stands behind a need, where an `attention` or an interaction alone
 *  does not say: omp waits long to send a failed request again, a dialog only
 *  the desk shows, omp's process died, or a message of omp's own named the
 *  idle wait. */
const NeedSource = z.enum(["retry", "desk", "crash", "omp"]);
export type NeedSource = z.infer<typeof NeedSource>;

const StoredNeed = z.object({
  reason: NoticeReason,
  detail: z.string(),
  interactionId: z.string().optional(),
  /** The turn it follows failed; absent otherwise. */
  failed: z.literal(true).optional(),
  source: NeedSource.optional(),
  /** When its wait began (epoch ms), when known. */
  at: z.number().optional(),
  /** Of a `retry`: when omp sends the request again (epoch ms). */
  until: z.number().optional(),
  released: z.boolean(),
  seen: z.boolean(),
});
export type StoredNeed = z.infer<typeof StoredNeed>;

/** One session's notice state, as the notifier last left it. */
const StoredNotice = z.object({
  sessionId: z.string(),
  title: z.string(),
  project: z.string(),
  /** What the session waits on; absent when nothing. */
  need: StoredNeed.optional(),
  /** What the phone was last sent: `"need"` when it is `need` itself. */
  shown: z.union([z.literal("need"), StoredNeed]).optional(),
  /** The session left the list; kept only for the clear the phone is owed. */
  gone: z.boolean(),
  /** Its run was open: a wait its room re-states to the next run began after
   *  this one, which never saw it. */
  runOpen: z.literal(true).optional(),
  /** The `at` of the latest idle wait seen: that one is decided. */
  idleAt: z.number().optional(),
});
export type StoredNotice = z.infer<typeof StoredNotice>;

/** On disk, each record stamped with when it last changed. */
const StoredFile = z.object({
  notices: z.array(StoredNotice.extend({ since: z.number() })),
});

/** `notify-state.json` in the agent's state dir (beside `notify-policy.json`). */
export function notifyStatePath(
  env: Record<string, string | undefined> = process.env,
): string {
  return join(stateDir(env), "notify-state.json");
}

/** Where the notifier keeps what it sent the phone across host-agent restarts. */
export interface NotifierStateStore {
  /** What the previous run left, as loaded. */
  readonly restored: readonly StoredNotice[];
  /** The notifier's sessions now; only the latest record per session is kept. */
  save(notices: readonly StoredNotice[]): void;
}

/**
 * The notifier's state in an owner-only JSON file: per session that waits on
 * the user or whose notice the phone may still show, the latest need and what
 * the phone was sent, and per live session whether its run was open and the
 * last idle wait seen. A restarted agent loads it, so it clears a notice pushed
 * before the restart once the session is answered or moves on, pushes a
 * wait still held back once the user has been away long enough, and tells a
 * wait that began while no agent ran from one already decided. A gone
 * session's record is dropped a day after it last changed. Reading and saving
 * never throw: a file that cannot be read starts empty, and a failed save
 * leaves the state in memory; both are reported.
 */
export class NotifyState implements NotifierStateStore {
  readonly #path: string;
  readonly #diagnostic: AgentDiagnosticSink;
  readonly #secretOptions: SecretOptions;
  readonly #now: () => number;
  #restored: StoredNotice[] = [];
  /** Per session, its record as last saved (JSON) and when it last changed. */
  #records = new Map<string, { json: string; since: number }>();
  /** The file's content as last written or loaded. */
  #written: string | undefined;
  /** Saves run one at a time, each writing the latest state. */
  #saving: Promise<void> = Promise.resolve();
  #pending: string | undefined;

  constructor(opts: {
    path: string;
    diagnostic?: AgentDiagnosticSink;
    secretOptions?: SecretOptions;
    now?: () => number;
  }) {
    this.#path = opts.path;
    this.#diagnostic = opts.diagnostic ?? noAgentDiagnostic;
    this.#secretOptions = opts.secretOptions ?? {};
    this.#now = opts.now ?? Date.now;
  }

  get restored(): readonly StoredNotice[] {
    return this.#restored;
  }

  /**
   * Whether an idle wait of `sessionId` from before this run, named by `at`,
   * still waits on the user, by what the previous run left: the run was open,
   * so the wait began after it, or nobody had seen the wait yet. An answered
   * or seen one does not, nor one there is no record of. What this run saves
   * changes nothing here.
   */
  leftWaiting(sessionId: string, at: number): boolean {
    const left = this.#restored.find((n) => n.sessionId === sessionId);
    if (left === undefined || left.gone) return false;
    const { need, runOpen, idleAt } = left;
    // A run that gave no reply before it ended leaves the wait before it.
    if (runOpen) return idleAt === undefined || at > idleAt;
    return (
      need?.reason === "idle" &&
      (need.source === undefined || need.source === "omp") &&
      !need.seen
    );
  }

  /** Read what the previous run left; a gone session's record older than
   *  {@link GONE_KEEP_MS} is dropped. */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#path, "utf8");
    } catch (err) {
      const missing =
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        err.code === "ENOENT";
      if (!missing)
        this.#diagnostic({ event: "notify_state_failed", code: "load-failed" });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const parsed = StoredFile.safeParse(json);
    if (!parsed.success) {
      this.#diagnostic({ event: "notify_state_failed", code: "load-failed" });
      return;
    }
    const now = this.#now();
    this.#written = text;
    for (const { since, ...notice } of parsed.data.notices) {
      if (notice.gone && now - since > GONE_KEEP_MS) continue;
      this.#restored.push(notice);
      this.#records.set(notice.sessionId, {
        json: JSON.stringify(notice),
        since,
      });
    }
  }

  save(notices: readonly StoredNotice[]): void {
    const now = this.#now();
    const records = new Map<string, { json: string; since: number }>();
    const stamped = notices.map((notice) => {
      const json = JSON.stringify(notice);
      const known = this.#records.get(notice.sessionId);
      const since = known?.json === json ? known.since : now;
      records.set(notice.sessionId, { json, since });
      return { ...notice, since };
    });
    this.#records = records;
    const content = `${JSON.stringify({ notices: stamped })}\n`;
    if (content === (this.#pending ?? this.#written)) return;
    this.#pending = content;
    this.#saving = this.#saving.then(async () => {
      const latest = this.#pending;
      this.#pending = undefined;
      if (latest === undefined || latest === this.#written) return;
      try {
        await writeFileAtomic(this.#path, latest, this.#secretOptions);
        this.#written = latest;
      } catch {
        this.#diagnostic({ event: "notify_state_failed", code: "save-failed" });
      }
    });
  }

  /** Resolves once every save asked for so far has run. */
  async settled(): Promise<void> {
    await this.#saving;
  }
}
