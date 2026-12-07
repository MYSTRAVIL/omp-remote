import { type Scheduler, defaultScheduler } from "@omp-remote/protocol";
import { readSecret } from "@omp-remote/protocol/ipc";
import { fileStamp } from "./devices";

/** How often the agent looks at `agent-token` for a token another process
 *  wrote (`omp-remote pair` renews it). */
export const TOKEN_POLL_MS = 2_000;

export interface TokenWatcherConfig {
  /** This machine's token file, `agent-token`. */
  path: string;
  /** The token read at start, if the file held one. */
  token: string | undefined;
  /** Hears each token the file holds that differs from the last one. */
  onChange: (token: string) => void;
  /** Poll timer source; injected in tests. */
  scheduler?: Scheduler;
  /** Default {@link TOKEN_POLL_MS}. */
  intervalMs?: number;
}

/**
 * Follows `agent-token` while the agent runs. `omp-remote pair` renews this
 * machine's token from another process, and the server retires the old token
 * as soon as anything dials `/agent` with the new one: an agent that went on
 * presenting the old token would be refused until it restarted. Every poll
 * compares the file's modification time, size and inode with the last read;
 * only a change reads it again. A missing or unreadable file keeps the token
 * the agent holds.
 */
export class TokenWatcher {
  readonly #cfg: TokenWatcherConfig;
  readonly #scheduler: Scheduler;
  #token: string | undefined;
  /** The file as last read; `undefined` before the first read. */
  #stamp: string | undefined;
  #checking: Promise<void> | undefined;
  #cancel: (() => void) | undefined;
  /** Set by `stop()`: a look still in flight then reports nothing. */
  #stopped = false;

  constructor(cfg: TokenWatcherConfig) {
    this.#cfg = cfg;
    this.#scheduler = cfg.scheduler ?? defaultScheduler;
    this.#token = cfg.token;
  }

  start(): void {
    if (this.#cancel !== undefined) return;
    this.#stopped = false;
    this.#cancel = this.#scheduler.setInterval(
      () => void this.#look(),
      this.#cfg.intervalMs ?? TOKEN_POLL_MS,
    );
  }

  /** Stop polling. A look already running calls no `onChange`. */
  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = undefined;
  }

  /** Look at the file once; a look already running is joined, not doubled. */
  #look(): Promise<void> {
    this.#checking ??= this.#check().finally(() => {
      this.#checking = undefined;
    });
    return this.#checking;
  }

  async #check(): Promise<void> {
    const stamp = await fileStamp(this.#cfg.path);
    if (stamp === undefined || stamp === this.#stamp) return;
    const token = await readSecret(this.#cfg.path).catch(() => undefined);
    if (this.#stopped || token === undefined) return;
    this.#stamp = stamp;
    if (token === this.#token) return;
    this.#token = token;
    this.#cfg.onChange(token);
  }
}
