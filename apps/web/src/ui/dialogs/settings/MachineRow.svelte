<script lang="ts" module>
  import type { NativeSelectItem } from "@mystravil/hardpoint";

  /** One machine in Settings > Machines: in the workspace, or paired here but not listed. */
  export interface MachineEntry {
    machineId: string;
    /** The display name: a name kept on this device, else the machine ID. */
    label: string;
    online: boolean;
    /** "Online · N sessions", "Last seen " (before `lastSeen`), or never seen. */
    status: string;
    /** When this device last saw the machine online (epoch ms), for one not online now. */
    lastSeen?: number;
  }

  /** A row's open step; a row at rest has none. */
  export type RowStep = "rename" | "confirm" | "forgetting";

  /** The away times a machine may wait for before it pushes, in seconds. */
  export const AWAY_CHOICES: NativeSelectItem[] = [
    { value: "0", label: "Always" },
    { value: "60", label: "1 min" },
    { value: "120", label: "2 min" },
    { value: "300", label: "5 min" },
    { value: "600", label: "10 min" },
    { value: "900", label: "15 min" },
    { value: "1800", label: "30 min" },
    { value: "3600", label: "1 hour" },
  ];
</script>

<script lang="ts">
  // One machine: its name and whether it is online (else when this device last
  // saw it), Rename and Forget, and how long the user must be away from it
  // before it pushes. Keyed by machineId in its list, so a half-typed name and
  // focus survive the redraws every streamed frame brings.
  import { Button, type DateTimePreference, NativeSelect, TextField, formatDateTime } from "@mystravil/hardpoint";
  import { flushSync } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import { on } from "svelte/events";
  import { timeAgo } from "../../../core/time-format";

  interface Props {
    machine: MachineEntry;
    /** Settings > Appearance > Date and time, for the last-seen tooltip. */
    timeFormat: DateTimePreference;
    step: RowStep | undefined;
    /** Offer Forget: false where nothing can forget a machine (local dev). */
    canForget: boolean;
    /** The away time saved for this machine; undefined without push to wait for. */
    awaySec: number | undefined;
    /** Opens a step, or folds the open one back to rest. */
    onstep(step: "rename" | "confirm" | undefined): void;
    onrename(name: string): void;
    /** Forgets the machine: true once forgotten, false when that failed, undefined when not asked. */
    onforget(): Promise<boolean | undefined>;
    onaway(choice: NativeSelectItem): void;
  }

  let { machine, timeFormat, step, canForget, awaySec, onstep, onrename, onforget, onaway }: Props = $props();

  const uid = $props.id();
  const busy = $derived(step === "forgetting");
  let draft = $state("");
  let renameButton = $state<HTMLElement | null>(null);
  let forgetButton = $state<HTMLElement | null>(null);
  let nameInput = $state<HTMLInputElement | null>(null);
  let keepButton = $state<HTMLElement | null>(null);
  let confirmButton = $state<HTMLElement | null>(null);

  function startRename(): void {
    draft = machine.label === machine.machineId ? "" : machine.label;
    onstep("rename");
    flushSync();
    nameInput?.focus();
    nameInput?.select();
  }

  function startForget(): void {
    onstep("confirm");
    flushSync();
    keepButton?.focus();
  }

  /** Back out of a rename or a forget, returning focus to the button that opened it. */
  function cancel(): void {
    const renaming = step === "rename";
    onstep(undefined);
    flushSync();
    (renaming ? renameButton : forgetButton)?.focus();
  }

  function save(event: SubmitEvent): void {
    event.preventDefault();
    onrename(draft);
    flushSync();
    renameButton?.focus();
  }

  async function forget(): Promise<void> {
    const forgotten = await onforget();
    if (forgotten === undefined) return;
    flushSync();
    if (!forgotten) confirmButton?.focus();
    // Once forgotten the row usually leaves with the machine; the section
    // takes focus then.
    else if (forgetButton?.isConnected) forgetButton.focus();
  }

  function chooseAway(value: string): void {
    const choice = AWAY_CHOICES.find((option) => option.value === value);
    if (choice) onaway(choice);
  }

  /**
   * Escape backs out of the open step rather than closing all of Settings.
   * Bits UI closes the dialog from a listener on the document, so the key
   * stops at the row.
   */
  const backOutOnEscape: Attachment<HTMLElement> = (row) =>
    on(row, "keydown", (event) => {
      if (event.key !== "Escape" || (step !== "rename" && step !== "confirm")) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    });
</script>

<li
  class="machine-row"
  aria-labelledby="{uid}-name"
  aria-describedby="{uid}-meta"
  {@attach backOutOnEscape}
>
  <div class="summary">
    <div class="copy">
      <span class="name" id="{uid}-name">{machine.label}</span>
      <span class="facts hp-caption" id="{uid}-meta"
        >{#if machine.label !== machine.machineId}<span>{machine.machineId} · </span>{/if}<span
          class={["status", machine.online && "is-online"]}>{machine.status}</span
        >{#if machine.lastSeen !== undefined}<time
            datetime={new Date(machine.lastSeen).toISOString()}
            title={formatDateTime(machine.lastSeen, { preference: timeFormat, shape: "full" })}
            >{timeAgo(machine.lastSeen, Date.now())}</time
          >{/if}</span
      >
    </div>
    {#if step === undefined}
      <div class="actions">
        <Button bind:ref={renameButton} aria-label="Rename {machine.label}" onclick={startRename}>
          Rename
        </Button>
        {#if canForget}
          <Button
            bind:ref={forgetButton}
            aria-label="Forget {machine.label} on this device"
            onclick={startForget}
          >
            Forget
          </Button>
        {/if}
      </div>
    {/if}
  </div>
  {#if step === "rename"}
    <form class="step" onsubmit={save}>
      <TextField
        label="Name on this device"
        hint="Stored on this device only. Leave empty to show {machine.machineId}."
        bind:value={draft}
        bind:ref={nameInput}
        class="machine-label"
        placeholder={machine.machineId}
        autocomplete="off"
        spellcheck={false}
        maxlength={64}
      />
      <div class="buttons">
        <Button onclick={cancel}>Cancel</Button>
        <Button variant="primary" type="submit">Save name</Button>
      </div>
    </form>
  {:else if step === "confirm" || step === "forgetting"}
    <div
      class="step"
      role="group"
      aria-labelledby="{uid}-question"
      aria-describedby="{uid}-detail"
      aria-busy={busy || undefined}
    >
      <p class="forget-question" id="{uid}-question">Forget {machine.label} on this device?</p>
      <p class="detail hp-caption" id="{uid}-detail">
        This removes the pairing from this browser only. The host keeps running and can be paired
        again with a new code.
      </p>
      <div class="buttons">
        <Button bind:ref={keepButton} disabled={busy} onclick={cancel}>Cancel</Button>
        <Button variant="primary" bind:ref={confirmButton} disabled={busy} onclick={forget}>
          Forget machine
        </Button>
      </div>
    </div>
  {/if}
  {#if awaySec !== undefined}
    <div class="away">
      <NativeSelect
        label="Notify when away for"
        aria-label="Notify when away from {machine.label} for"
        aria-describedby="{uid}-away"
        items={AWAY_CHOICES}
        value={String(awaySec)}
        onchange={(event) => chooseAway(event.currentTarget.value)}
      />
      <p class="detail hp-caption" id="{uid}-away">
        Pushes wait until this machine has had no keyboard or mouse input for this long. Machines
        other than Windows always push.
      </p>
    </div>
  {/if}
</li>

<style>
  .machine-row {
    padding: var(--space-4);
  }
  .machine-row:not(:first-child) {
    border-top: 1px solid var(--border);
  }
  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3) var(--space-4);
  }
  .copy {
    display: flex;
    flex: 1 1 180px;
    flex-direction: column;
    gap: var(--space-1);
    min-width: 0;
  }
  .name {
    font-family: var(--mono);
    font-size: var(--type-dense);
    overflow-wrap: anywhere;
  }
  .facts {
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  /* Online reads green: a small square before the status. */
  .status.is-online {
    color: var(--text);
  }
  .status.is-online::before {
    content: "";
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-right: 7px;
    vertical-align: 0.05em;
    background: var(--ok);
  }
  .actions,
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .buttons {
    justify-content: flex-end;
    margin-top: var(--space-4);
  }
  .step,
  .away {
    margin-top: var(--space-4);
  }
  .step :global(.machine-label) {
    font-family: var(--mono);
  }
  .forget-question {
    margin: 0;
    font-size: var(--type-dense);
    font-weight: 500;
    overflow-wrap: anywhere;
  }
  .detail {
    margin: var(--space-2) 0 0;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
</style>
