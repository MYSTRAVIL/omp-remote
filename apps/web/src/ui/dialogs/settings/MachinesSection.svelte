<script lang="ts">
  // Settings > Machines: every machine in the workspace and every one paired
  // here, each with whether it is online (else when this device last saw it), a
  // name kept on this device, how long the user must be away from it before it
  // pushes, and a confirmed "Forget on this device". The form to pair another
  // machine ends the page. The rows follow ctx, so they stay live while the
  // page is open; they are keyed by machineId, so a half-typed name survives.
  import { Button, type NativeSelectItem, TextField } from "@mystravil/hardpoint";
  import { flushSync } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import { SvelteMap } from "svelte/reactivity";
  import { timeFormatReader } from "../../date-time";
  import type { WorkspaceContext } from "../workspace-context";
  import MachineRow, { type MachineEntry, type RowStep } from "./MachineRow.svelte";
  import { savedOutcome } from "./saved-outcome";

  interface Props {
    ctx: WorkspaceContext;
    /** A machine was forgotten: drop what else this device keeps for it. */
    onforget(machineId: string): void;
    /** A pair started (`true`) or settled (`false`); its prompt stacks on Settings. */
    onpairing(running: boolean): void;
  }

  let { ctx, onforget, onpairing }: Props = $props();

  const uid = $props.id();
  /** Settings > Appearance > Date and time, for each row's last-seen tooltip. */
  const timeFormat = $derived(timeFormatReader(ctx.handlers.appearance));
  /** The page's first line: from it, the page's title, which takes focus
   *  once a forgotten machine's row has gone, so focus stays on the page. */
  let intro = $state<HTMLElement | null>(null);

  const machines = $derived.by((): MachineEntry[] => {
    const handlers = ctx.handlers;
    const out: MachineEntry[] = [];
    const placed = new Set<string>();
    /** `sessions` is the session count of a machine online now; undefined otherwise. */
    const place = (machineId: string, label: string, sessions?: string): void => {
      placed.add(machineId);
      const lastSeen = sessions === undefined ? handlers.machineLastSeen?.(machineId) : undefined;
      out.push({
        machineId,
        label,
        online: sessions !== undefined,
        status:
          sessions !== undefined
            ? `Online · ${sessions}`
            : lastSeen === undefined
              ? "Not seen online on this device yet"
              : "Last seen ",
        ...(lastSeen === undefined ? {} : { lastSeen }),
      });
    };
    for (const machine of ctx.tree) {
      const count = machine.projects.reduce((total, project) => total + project.sessions.length, 0);
      // Cached rows awaiting this load's snapshot, or kept for a machine the
      // relay no longer lists, do not show a machine online.
      place(
        machine.machineId,
        machine.label,
        machine.stale || machine.offline
          ? undefined
          : `${count} ${count === 1 ? "session" : "sessions"}`,
      );
    }
    // Paired here but not online (e.g. retired): still renameable and forgettable.
    for (const [machineId, label] of handlers.pairedMachines?.() ?? [])
      if (!placed.has(machineId)) place(machineId, label);
    return out;
  });

  /** Each row's open step, by machineId; a row at rest has none. */
  const steps = new SvelteMap<string, RowStep>();
  /** What the last rename, away time or forget did. */
  let status = $state("");
  let code = $state("");
  let pairing = $state(false);
  /** main's pairing status line, while this section shows it. */
  let pairStatus: HTMLElement | undefined;

  /** Opens a row's step, folding any other open rename or forget back to rest. */
  function setStep(machineId: string, step: "rename" | "confirm" | undefined): void {
    if (step === undefined) {
      steps.delete(machineId);
      return;
    }
    for (const [other, open] of [...steps])
      if (other !== machineId && open !== "forgetting") steps.delete(other);
    steps.set(machineId, step);
  }

  function rename(machineId: string, typed: string): void {
    const name = typed.trim();
    const saved = ctx.handlers.onRenameMachine(machineId, name);
    const outcome =
      name && name !== machineId
        ? `${machineId} is named “${name}” on this device.`
        : `${machineId} is shown by its machine ID.`;
    status = saved
      ? outcome
      : `${outcome} Browser storage is unavailable, so the name resets when this page reloads.`;
    steps.delete(machineId);
  }

  /** Save the away time picked for a machine, which tells it at once when it is connected. */
  function setAway(machine: MachineEntry, choice: NativeSelectItem): void {
    const notifyAway = ctx.handlers.notifyAway;
    if (notifyAway === undefined) return;
    status = savedOutcome(
      notifyAway.setAwaySec(machine.machineId, Number(choice.value)),
      choice.value === "0"
        ? `${machine.label} pushes whenever a session needs you.`
        : `${machine.label} pushes once it has had no keyboard or mouse input for ${choice.label}.`,
    );
  }

  /** Forgets a machine whose question is open: true once forgotten, false when that failed. */
  async function forget({ machineId, label }: MachineEntry): Promise<boolean | undefined> {
    const forgetMachine = ctx.handlers.onForgetMachine;
    if (forgetMachine === undefined || steps.get(machineId) !== "confirm") return undefined;
    steps.set(machineId, "forgetting");
    status = `Forgetting ${label}…`;
    let reconnected: boolean;
    try {
      reconnected = await forgetMachine(machineId);
    } catch {
      status = `Could not forget ${label}. Try again.`;
      steps.set(machineId, "confirm");
      return false;
    }
    onforget(machineId);
    status = reconnected
      ? `Forgot ${label} on this device. The host keeps running and can be paired again with a new code.`
      : `Forgot ${label} on this device, but reconnecting to your other machines failed. Reload the page to reconnect.`;
    steps.delete(machineId);
    flushSync();
    if (!machines.some((machine) => machine.machineId === machineId))
      intro
        ?.closest(".hp-settings-layout-page")
        ?.querySelector<HTMLElement>(".hp-settings-layout-title")
        ?.focus();
    return true;
  }

  async function pair(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const onPair = ctx.handlers.onPair;
    const typed = code.trim();
    if (pairing || onPair === undefined || typed === "") return;
    pairing = true;
    onpairing(true);
    try {
      // The code is single use: a paired machine leaves nothing to retype.
      if (await onPair(typed)) code = "";
    } catch {
      if (pairStatus) pairStatus.textContent = "Pairing failed. Check the code and try again.";
    } finally {
      pairing = false;
      onpairing(false);
    }
  }

  /**
   * Shows main's pairing status line ("Paired <name>.") under the form, and
   * puts it back in the body when the section goes, for the next workspace.
   */
  const showPairStatus: Attachment<HTMLElement> = (slot) => {
    const line = document.querySelector<HTMLElement>(".pair-status") ?? document.createElement("p");
    line.classList.add("pair-status");
    line.setAttribute("role", "status");
    line.setAttribute("aria-live", "polite");
    slot.append(line);
    pairStatus = line;
    return () => {
      pairStatus = undefined;
      document.body.append(line);
    };
  };
</script>

<p class="section-copy" bind:this={intro}>
  Last seen is when this device last saw a machine online. Your other devices keep their own
  record.
</p>
{#if machines.length > 0}
  <ul class="machines" aria-label="Machines">
    {#each machines as machine (machine.machineId)}
      <MachineRow
        {machine}
        timeFormat={timeFormat()}
        step={steps.get(machine.machineId)}
        canForget={ctx.handlers.onForgetMachine !== undefined}
        awaySec={ctx.handlers.notifyAway?.awaySec(machine.machineId)}
        onstep={(step) => setStep(machine.machineId, step)}
        onrename={(name) => rename(machine.machineId, name)}
        onforget={() => forget(machine)}
        onaway={(choice) => setAway(machine, choice)}
      />
    {/each}
  </ul>
{:else}
  <p class="field-hint empty">No machine snapshots received yet.</p>
{/if}
<p class="field-hint preference-status" role="status">{status}</p>
{#await ctx.handlers.deviceId?.() then deviceId}
  {#if deviceId}
    <div class="device">
      <h4 class="settings-subtitle" id="{uid}-device">This device</h4>
      <p class="section-copy">
        Match this ID with the list <code>omp-remote devices</code> prints on a computer, for
        example to remove this device there.
      </p>
      <TextField label="Device ID" value={deviceId} class="device-id" readonly />
    </div>
  {/if}
{/await}
{#if ctx.handlers.onPair}
  <form
    class="pair-form"
    aria-labelledby="{uid}-pair"
    aria-busy={pairing || undefined}
    onsubmit={pair}
  >
    <h4 class="settings-subtitle" id="{uid}-pair">Pair a machine</h4>
    <p class="section-copy">
      On the computer, run omp-remote join with this server's address (omp-remote pair if it is
      already on this server). Type the pairing code it prints, and keep it in view to compare the
      verification code.
    </p>
    <TextField
      label="Pairing code"
      bind:value={code}
      class="pair-code"
      placeholder="Enter pairing code"
      autocomplete="off"
      autocapitalize="off"
      spellcheck={false}
      required
      readonly={pairing}
    />
    <div class="pair-actions">
      <Button variant="primary" type="submit" disabled={pairing}>Pair machine</Button>
    </div>
    <div {@attach showPairStatus}></div>
  </form>
{/if}

<style>
  .machines {
    margin: var(--space-4) 0 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--border);
  }
  .empty {
    margin-top: var(--space-3);
  }
  .pair-form {
    margin-top: var(--space-8);
  }
  .pair-form :global(.pair-code) {
    font-family: var(--mono);
  }
  .device {
    margin-top: var(--space-8);
  }
  .device :global(.device-id) {
    font-family: var(--mono);
  }
  .pair-actions {
    margin-top: var(--space-4);
  }
</style>
