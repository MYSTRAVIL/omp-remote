<script lang="ts" module>
  import type { ApprovalMode } from "@omp-remote/protocol";
  import type { ComposerSendMode } from "../../../core/composer-preferences";
  import type { EffortChoice } from "../launch-choices";
  import type { Choice } from "./PreferenceSelect.svelte";

  const SEND_MODE_CHOICES: readonly Choice<ComposerSendMode>[] = [
    { value: "followUp", label: "Queue" },
    { value: "steer", label: "Steer" },
  ];

  /** The saved defaults the dropdowns show; "" for no default machine. */
  interface Saved {
    machine: string;
    effort: EffortChoice;
    approval: ApprovalMode;
    sendMode: ComposerSendMode;
  }
</script>

<script lang="ts">
  // Settings > New sessions: what New session starts with (machine, each
  // machine's model, effort, approval mode) and the default send action. Each
  // choice is saved at once and said so.
  import { APPROVAL_CHOICES, EFFORT_CHOICES } from "../launch-choices";
  import type { WorkspaceContext } from "../workspace-context";
  import DefaultModel from "./DefaultModel.svelte";
  import PreferenceSelect from "./PreferenceSelect.svelte";
  import { settingsMachines } from "./settings-machines";

  interface Props {
    ctx: WorkspaceContext;
  }

  let { ctx }: Props = $props();

  /** Bumped by every write: the preferences have no subscribe. */
  let version = $state(0);
  let launchStatus = $state("");
  let sendStatus = $state("");

  const machines = $derived(
    settingsMachines(ctx.tree, ctx.handlers.pairedMachines?.()).map((machine) => ({
      ...machine,
      catalog: ctx.tree.find((node) => node.machineId === machine.machineId)?.catalog,
    })),
  );
  const machineChoices = $derived([
    { value: "", label: "No default" },
    ...machines.map(({ machineId, label }) => ({ value: machineId, label })),
  ]);
  /** What is saved, read again after each write here and on every draw (a
   *  forgotten machine is no longer the default one). */
  const saved = $derived.by((): Saved => {
    version;
    ctx.tree;
    return {
      machine: ctx.launch.defaultMachine ?? "",
      effort: ctx.launch.defaultEffort ?? "",
      approval: ctx.launch.approvalMode,
      sendMode: ctx.composer.mode,
    };
  });

  /** Read the saved values again after a write; passes on whether it was stored. */
  function wrote(stored: boolean): boolean {
    version += 1;
    return stored;
  }
</script>

<p class="section-copy">
  New session starts with these. You can change any of them for one session before starting it.
</p>
<PreferenceSelect
  label="Default machine"
  choices={machineChoices}
  value={saved.machine}
  hint="Chosen when you open New session without picking a machine, if it is online."
  save={(machineId) => wrote(ctx.launch.setDefaultMachine(machineId || undefined))}
  outcome={(choice) =>
    choice.value === ""
      ? "New session starts on the machine you chose last."
      : `New session starts on ${choice.label} whenever it is online.`}
  onoutcome={(text) => (launchStatus = text)}
/>
<fieldset class="models">
  <legend class="hp-label">Default model</legend>
  {#each machines as machine (machine.machineId)}
    <DefaultModel
      machineId={machine.machineId}
      label={machine.label}
      catalog={machine.catalog}
      launch={ctx.launch}
      schedule={ctx.handlers.schedule}
      now={ctx.handlers.now}
      onoutcome={(text) => (launchStatus = text)}
    />
  {:else}
    <p class="field-hint">Pair a machine to choose the model its new sessions start with.</p>
  {/each}
</fieldset>
<PreferenceSelect
  label="Default effort"
  choices={EFFORT_CHOICES}
  value={saved.effort}
  hint="How much the model thinks. omp default leaves it to omp."
  save={(level) => wrote(ctx.launch.setDefaultEffort(level || undefined))}
  outcome={(choice) =>
    choice.value === ""
      ? "New sessions start at omp's default effort."
      : `New sessions start at ${choice.label} effort.`}
  onoutcome={(text) => (launchStatus = text)}
/>
<PreferenceSelect
  label="Default approval mode"
  choices={APPROVAL_CHOICES}
  value={saved.approval}
  hint="Used when you open New session. You can override it for an individual session before starting."
  save={(mode) => wrote(ctx.launch.setApprovalMode(mode))}
  outcome={(choice) => `${choice.label} is the default approval mode in this browser.`}
  onoutcome={(text) => (launchStatus = text)}
/>
<p class="field-hint preference-status" role="status">{launchStatus}</p>
<!-- The default send action lives with the other defaults, in one place. -->
<PreferenceSelect
  label="Default send action"
  choices={SEND_MODE_CHOICES}
  value={saved.sendMode}
  hint="Queue waits for the active turn to finish; Steer redirects it; both start at once when the session is idle. This sets the send button and Ctrl + Enter. The message menu has the other action, and Interrupt, which stops the turn without sending your draft."
  save={(mode) => wrote(ctx.composer.setMode(mode))}
  outcome={(choice) => `${choice.label} is the default in this browser.`}
  onoutcome={(text) => (sendStatus = text)}
/>
<p class="field-hint preference-status" role="status">{sendStatus}</p>

<style>
  .models {
    min-width: 0;
    margin: var(--space-5) 0;
    padding: 0;
    border: 0;
  }
  legend {
    margin-bottom: var(--space-3);
    padding: 0;
    color: var(--muted);
  }
</style>
