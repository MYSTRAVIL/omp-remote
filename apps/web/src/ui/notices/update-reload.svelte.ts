import { toast } from "@mystravil/hardpoint";
import {
  type HistoryStorage,
  type MarkerStorage,
  type UpdateAction,
  markUpdateReload,
  recordUpdate,
  takeUpdateReload,
} from "../../core/update-policy";

export interface UpdateReloadDeps {
  /** Holds the one-shot reload marker; production passes `sessionStorage`. */
  storage: MarkerStorage;
  /**
   * Keeps the builds this browser updated to, for Settings > About;
   * production passes `localStorage`.
   */
  history: HistoryStorage;
  /** Production passes `location.reload`. */
  reload: () => void;
  /** When an update lands (epoch ms); defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Moving the page onto a new build. After an update reload it says which
 * build is running, in a toast, and adds that build to the history Settings >
 * About lists. While the user is using the page the reload waits for the
 * next time it hides, and when reloading would lose a draft or a passkey
 * prompt (see `decideUpdateAction`) it waits for the user. While a new build
 * waits, the rail's "Update now" button offers it; nothing else does.
 */
export class UpdateReload {
  readonly #storage: MarkerStorage;
  readonly #history: HistoryStorage;
  readonly #reload: () => void;
  readonly #now: () => number;
  /** A new build took control and has not been loaded yet. */
  #waiting = $state(false);

  constructor(deps: UpdateReloadDeps) {
    this.#storage = deps.storage;
    this.#history = deps.history;
    this.#reload = deps.reload;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * A new build took control and this page still runs the old one, whether
   * it is deferred or held for a draft: the rail's "Update now" offers it.
   */
  get waiting(): boolean {
    return this.#waiting;
  }

  /** On load: if this load follows an update reload, say so once and record it. */
  announce(buildId: string): void {
    if (!takeUpdateReload(this.#storage)) return;
    recordUpdate(this.#history, buildId, this.#now());
    toast(`Updated to ${buildId}`);
  }

  /**
   * A new build took control of the page, or the page hid while it waits:
   * reload now, or hold it. A held update (deferred, or kept for a draft, a
   * passkey prompt or page-only work) never reloads by itself here; the
   * owner decides again when the page hides.
   */
  apply(action: UpdateAction): void {
    this.#waiting = true;
    if (action === "reload") this.reloadNow();
  }

  /** Reload into the new build, leaving the marker the next load announces. */
  reloadNow(): void {
    markUpdateReload(this.#storage);
    this.#reload();
  }
}
