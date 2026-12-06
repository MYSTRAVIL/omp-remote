<script lang="ts" module>
  import type { ModelPick } from "../model-pick";

  /** The model id a picker row stands for: "" for omp's default; undefined for an effort row. */
  function pickedModel(pick: ModelPick): string | undefined {
    switch (pick.kind) {
      case "default":
        return "";
      case "role":
        return pick.role.modelId;
      case "model":
        return pick.model.id;
      case "effort":
        return undefined;
    }
  }
</script>

<script lang="ts">
  // Settings > New sessions: one machine's default model, as New session picks
  // one: the machine's cached catalog in the picker, or only the id field. The
  // id is saved as typed and said once the field is left; a pick is saved and
  // said at once. While the catalog is on its way, the picker waits.
  import { type Loadable, type PendingClock, type PendingSchedule, TextField, delayed } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import type { LaunchPreferences } from "../../../core/launch-preferences";
  import type { MachineCatalog } from "../../../core/machine-catalogs";
  import ModelPicker from "../ModelPicker.svelte";
  import type { ModelPickerControls, PickerCatalog } from "../model-pick";
  import { savedOutcome } from "./saved-outcome";

  interface Props {
    machineId: string;
    label: string;
    /** The machine's catalog as the tree has it (`MachineNode.catalog`);
     *  undefined for a machine the tree does not list: none. */
    catalog: Loadable<MachineCatalog | undefined> | undefined;
    launch: LaunchPreferences;
    /** Times the picker's wait (`ControlHandlers.schedule`); the window's timer when undefined. */
    schedule?: PendingSchedule | undefined;
    /** The clock `schedule` runs on (`ControlHandlers.now`). */
    now?: PendingClock | undefined;
    /** Says what a saved choice did. */
    onoutcome(text: string): void;
  }

  let { machineId, label, catalog, launch, schedule, now, onoutcome }: Props = $props();

  const uid = $props.id();
  let typed = $state(untrack(() => launch.defaultModel(machineId)));
  const model = $derived(typed.trim());
  /** The catalog the picker lists; an identical one draws nothing. */
  const listed = $derived(catalog?.state === "ready" ? catalog.value : undefined);
  /** Not known yet, and on its way (the store waits only for one that can come). */
  const listPending = $derived(catalog?.state === "pending");
  /** The wait has lasted past the skeleton delay (on the handlers' clock):
   *  the picker shows, waiting, and stays the skeleton hold. */
  const listLate = delayed(() => listPending, {
    schedule: untrack(() => schedule),
    now: untrack(() => now),
  });
  const listWaiting = $derived(listPending || listLate.current);
  const pickerCatalog: PickerCatalog = $derived({
    models: listed?.models ?? [],
    roles: listed?.roles ?? [],
    currentId: model || undefined,
  });
  let picker = $state<ModelPickerControls>();

  function pick(choice: ModelPick): void {
    const id = pickedModel(choice);
    if (id === undefined) return;
    typed = id;
    save(true);
    // Back to the root list, which shows what was picked.
    picker?.reset();
  }

  function save(announce: boolean): void {
    const saved = launch.setDefaultModel(machineId, typed);
    if (!announce) return;
    const id = launch.defaultModel(machineId);
    onoutcome(
      savedOutcome(
        saved,
        id
          ? `New sessions on ${label} start with ${id}.`
          : `New sessions on ${label} start with omp's default model.`,
      ),
    );
  }

  // A new catalog, or a typed id, redraws the list on screen: render() reads
  // the picker's catalog, so a change to it runs this again.
  $effect(() => picker?.render());
</script>

<fieldset aria-labelledby="{uid}-machine">
  <span class="hp-mono caption" id="{uid}-machine">{label}</span>
  <div hidden={listed === undefined && !listLate.current}>
    <ModelPicker
      bind:this={picker}
      heading="h4"
      rootTitle="Model"
      effort={false}
      defaultLabel="omp default"
      catalog={pickerCatalog}
      pending={listWaiting}
      {schedule}
      {now}
      inline
      onPick={pick}
    />
  </div>
  <TextField
    label="Model id"
    class="model-id"
    bind:value={
      () => typed,
      (value) => {
        typed = value;
        save(false);
      }
    }
    onchange={() => save(true)}
    placeholder="Leave empty for omp's default"
    spellcheck={false}
    autocomplete="off"
    autocapitalize="off"
    hint={listWaiting
      ? "Type a model id, or leave it empty for omp's default."
      : listed
        ? "Pick a role or model above, or type a model id. Leave it empty for omp's default."
        : "This device has no model list for this machine yet; it saves one when a session there reports its models. Type a model id, or leave it empty for omp's default."}
  />
</fieldset>

<style>
  fieldset {
    display: grid;
    gap: var(--space-3);
    min-width: 0;
    margin: 0 0 var(--space-5);
    padding: 0;
    border: 0;
  }
  fieldset:last-child {
    margin-bottom: 0;
  }
  .caption {
    overflow-wrap: anywhere;
  }
  /* Model ids are identifiers. */
  fieldset :global(.model-id) {
    font-family: var(--mono);
  }
</style>
