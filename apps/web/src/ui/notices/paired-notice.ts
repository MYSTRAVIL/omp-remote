/** What the notice needs of a machine row (`MachineNode`). */
export interface PairedRow {
  readonly machineId: string;
  /** Rows are a cache, or await the live list. */
  readonly stale?: true;
  readonly syncing?: true;
  /** The machine is not reporting. */
  readonly offline?: true;
  readonly unpaired?: true;
}

export interface PairedNoticeDeps {
  /** Shows the message in a toast; the handle removes it. */
  show(message: string): { dismiss(): void };
}

/** Whether the row is the machine's own live list: its `sessions` snapshot is in. */
function reported(row: PairedRow | undefined): boolean {
  return (
    row !== undefined &&
    row.stale !== true &&
    row.syncing !== true &&
    row.offline !== true &&
    row.unpaired !== true
  );
}

/**
 * The "Paired <machine>. Its sessions appear when it reports in." message. It
 * says what is still to come, so it goes once that has happened: when the
 * machine's first live `sessions` snapshot arrives, or when the user opens a
 * session. A machine that already reported when the message showed never
 * arms the first rule (nothing is coming), and the toast's own timer ends it.
 */
export class PairedNotice {
  readonly #deps: PairedNoticeDeps;
  #shown: { machineId: string; armed: boolean; dismiss(): void } | undefined;

  constructor(deps: PairedNoticeDeps) {
    this.#deps = deps;
  }

  /** The message shows and waits for its machine's first list: `settle`
   *  has something to do. */
  get waiting(): boolean {
    return this.#shown?.armed === true;
  }

  /** Says `machineId` was paired; `rows` is the tree as it stands. */
  show(machineId: string, message: string, rows: readonly PairedRow[]): void {
    this.dismiss();
    const handle = this.#deps.show(message);
    this.#shown = {
      machineId,
      armed: !reported(rows.find((row) => row.machineId === machineId)),
      dismiss: () => handle.dismiss(),
    };
  }

  /** The tree changed: the message goes once the machine's first list is in. */
  settle(rows: readonly PairedRow[]): void {
    const shown = this.#shown;
    if (shown === undefined || !shown.armed) return;
    if (reported(rows.find((row) => row.machineId === shown.machineId)))
      this.dismiss();
  }

  /** A session opened, or the message no longer applies. */
  dismiss(): void {
    this.#shown?.dismiss();
    this.#shown = undefined;
  }
}
