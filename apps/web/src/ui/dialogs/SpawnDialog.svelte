<script lang="ts" module>
  import type { ApprovalMode } from "@omp-remote/protocol";

  /** What each mode asks before, as omp's `--approval-mode` means it, and
   *  where the question is answered. */
  const APPROVAL_MODE_HINTS: Record<ApprovalMode, string> = {
    "always-ask":
      "Asks before anything that edits files or runs code. Answer here or at the terminal. Applies to this session only.",
    write:
      "Asks before anything that runs code; file edits go ahead. Answer here or at the terminal. Applies to this session only.",
    yolo: "Tools run without approval. Applies to this session only.",
  };
</script>

<script lang="ts">
  // New session: start OMP on a machine in the workspace, or resume one of
  // its stored sessions. `SpawnState` holds the form and does what each
  // control asks; this draws it and moves focus after a change. The body
  // mounts while the dialog is open, so each open starts the pickers and
  // Past sessions at rest. Props: `spawn`, the form, which `WorkspaceDialogs`
  // opens and hands every draw.
  import { Button, Dialog, NativeSelect, TextArea, TextField, delayed } from "@mystravil/hardpoint";
  import type { DialogActionsSnippetProps } from "@mystravil/hardpoint";
  import { flushSync, untrack } from "svelte";
  import type { KnownProject } from "../../core/launch-preferences";
  import ModelPicker from "./ModelPicker.svelte";
  import PastSessions from "./PastSessions.svelte";
  import ProjectPicker from "./ProjectPicker.svelte";
  import { APPROVAL_CHOICES, EFFORT_CHOICES, openInChoices } from "./launch-choices";
  import type { ModelPick, ModelPickerControls, PickerCatalog } from "./model-pick";
  import type { ResumeChoice } from "./past-sessions";
  import type { ProjectPickerControls } from "./project-pick";
  import type { SpawnState } from "./spawn-state.svelte";

  let { spawn }: { spawn: SpawnState } = $props();

  const uid = $props.id();
  const approvalId = `${uid}-approval`;
  let panel = $state<HTMLElement | null>(null);
  let projectPicker = $state<ProjectPickerControls | null>(null);
  let modelPicker = $state<ModelPickerControls | null>(null);
  let cwdInput = $state<HTMLInputElement | null>(null);
  let pastToggle = $state<HTMLElement | null>(null);

  const machineOptions = $derived(
    spawn.tree.map((machine) => {
      const { machineId, label } = machine;
      const count = machine.projects.reduce((total, project) => total + project.sessions.length, 0);
      const sessions = `${count} ${count === 1 ? "session" : "sessions"}`;
      const name = label === machineId ? label : `${label} (${machineId})`;
      return {
        value: machineId,
        label: machine.offline === true ? `${name} · Offline · ${sessions}` : `${name} · ${sessions}`,
      };
    }),
  );
  /** Why Start waits: the chosen machine left the workspace, or is offline. */
  const machineHint = $derived.by(() => {
    const chosen = spawn.machine;
    if (spawn.machineId === "" || (chosen !== undefined && chosen.offline !== true)) return "";
    return chosen === undefined
      ? "The machine you chose is unavailable. Choose another one."
      : `${chosen.label} is offline. Sessions can't start until it reconnects.`;
  });
  /** Open in shows only for a machine whose agent says where it can open one. */
  const openInHint = $derived(
    spawn.spawnTargets?.available.includes("vscode") === false
      ? "VS Code needs the omp-manager extension (0.4.0 or later) and a VS Code window opened once on that machine."
      : "",
  );
  /** Off while a start is sent, or while the chosen machine is not listed. */
  const projectOff = $derived(spawn.spawning || spawn.machine === undefined);
  /** The chosen machine's catalog as the tree has it (`MachineNode.catalog`). */
  const catalogState = $derived(spawn.machine?.catalog);
  /** The chosen machine's last-known catalog; only the id field without one. */
  const catalog = $derived(catalogState?.state === "ready" ? catalogState.value : undefined);
  /** Not known yet, and on its way (the store waits only for one that can come). */
  const catalogPending = $derived(catalogState?.state === "pending");
  /** The wait has lasted past the skeleton delay (on the handlers' clock):
   *  the picker shows, waiting, and stays the skeleton hold. */
  const catalogLate = delayed(() => catalogPending, {
    schedule: untrack(() => spawn.schedule),
    now: untrack(() => spawn.now),
  });
  const catalogWaiting = $derived(catalogPending || catalogLate.current);
  const currentId = $derived(spawn.model.trim() || undefined);
  const pickerCatalog: PickerCatalog = $derived({
    models: catalog?.models ?? [],
    roles: catalog?.roles ?? [],
    currentId,
  });

  // A new catalog, or a typed id, redraws the list on screen: render() reads
  // the picker's catalog, so a change to it runs this again.
  $effect(() => modelPicker?.render());

  /** A remembered project is chosen from the picker; without one, the path
   *  is typed. From a project heading whose machine named no directory, the
   *  project list opens over the form, unless the form is off while a start
   *  is being sent (a pick could not change it). */
  function focusOnOpen(event: Event): void {
    event.preventDefault();
    if (
      spawn.listProjects &&
      !spawn.spawning &&
      spawn.projects.length > 0 &&
      projectPicker
    ) {
      projectPicker.setOpen(true);
      return;
    }
    const start = spawn.projects.length > 0
      ? panel?.querySelector<HTMLElement>(".project button[aria-haspopup]")
      : panel?.querySelector<HTMLElement>(".cwd input");
    start?.focus({ preventScroll: true });
  }

  function pickProject(cwd: string): void {
    spawn.chooseProject(cwd);
    flushSync();
    if (cwd) projectPicker?.focus();
    else cwdInput?.focus();
  }

  function dropProject(project: KnownProject, action: "hide" | "remove"): void {
    if (spawn.spawning) return;
    const next = spawn.dropProject(project, action);
    flushSync();
    // The row is gone: focus the same action on the row that took its place,
    // or the directory field once no remembered project is left.
    if (!next || !projectPicker?.focusRow(next.cwd, action)) cwdInput?.focus();
  }

  function pickModel(pick: ModelPick): void {
    spawn.pickModel(pick);
    // Back to the root list, which shows what was picked.
    modelPicker?.reset();
  }

  function resumeFrom(choice: ResumeChoice): void {
    spawn.resumeFrom(choice);
    flushSync();
    // Approval mode is the one choice still to confirm.
    document.getElementById(approvalId)?.focus();
  }

  function startNew(): void {
    spawn.cancelResume();
    flushSync();
    pastToggle?.focus();
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    void spawn.start();
  }
</script>

<!-- The status line sits with Start, so it stays in view under the scrolling
     body, even with the keyboard up. -->
{#snippet actions({ close }: DialogActionsSnippetProps)}
  <p class="status" role="status">{spawn.status}</p>
  <Button variant="secondary" onclick={close}>Cancel</Button>
  <Button variant="primary" type="submit" form="{uid}-form" disabled={!spawn.canStart}
    >{spawn.resume === undefined ? "Start session" : "Resume session"}</Button
  >
{/snippet}

<Dialog
  bind:open={spawn.dialog.open}
  bind:ref={panel}
  title="New session"
  description="Start OMP on a machine in your workspace. The session appears once the host reports it."
  closeLabel="Close new session"
  fullscreen
  onOpenAutoFocus={focusOnOpen}
  {actions}
>
  <form id="{uid}-form" class="form" aria-busy={spawn.spawning || undefined} onsubmit={submit}>
    <div>
      <NativeSelect
        label="Machine"
        items={machineOptions}
        value={spawn.machineId}
        disabled={spawn.spawning || spawn.tree.length === 0}
        aria-describedby="{uid}-machine-hint"
        onchange={(event) => spawn.selectMachine(event.currentTarget.value)}
      />
      <p class="hint hp-caption" id="{uid}-machine-hint" role="status">{machineHint}</p>
    </div>

    <!-- The project picker, the custom directory and Past sessions, off together. -->
    <fieldset class="project" disabled={projectOff}>
      {#if spawn.projects.length > 0}
        <ProjectPicker
          bind:this={projectPicker}
          projects={spawn.projects}
          chosen={spawn.chosenProject}
          typed={spawn.typed}
          disabled={projectOff}
          onPick={pickProject}
          onHide={(project) => dropProject(project, "hide")}
          onRemove={(project) => dropProject(project, "remove")}
          onOverlay={spawn.overlay}
          projectIcon={(name) => spawn.projectIcon(name)}
        />
      {/if}
      <div class="cwd" hidden={spawn.chosenProject !== ""}>
        <TextField
          label="Working directory (cwd)"
          hint="A full path to an existing directory on that machine."
          class="mono"
          bind:ref={cwdInput}
          bind:value={() => spawn.typed, (value) => spawn.setCwd(value)}
          placeholder="Absolute path on the host machine"
          required={spawn.chosenProject === ""}
          spellcheck={false}
          autocomplete="off"
          autocapitalize="off"
        />
      </div>
      <PastSessions
        machineId={spawn.machineId}
        cwd={spawn.chosenCwd}
        history={spawn.history}
        schedule={spawn.schedule}
        now={spawn.now}
        disabled={spawn.spawning}
        offline={spawn.machine === undefined || spawn.machine.offline === true}
        onResume={resumeFrom}
        bind:toggleRef={pastToggle}
      />
    </fieldset>

    <div class="resume" hidden={spawn.resume === undefined}>
      <p class="resume-copy" aria-live="polite">
        {#if spawn.resume}Resumes “{spawn.resume.title}”, last active {spawn.resume.ago}. It keeps its own model.{/if}
      </p>
      <Button type="button" variant="secondary" disabled={spawn.spawning} onclick={startNew}>Start new instead</Button>
    </div>

    <!-- Hidden while resuming: omp restores the stored session's own model. -->
    <fieldset
      class="model"
      aria-labelledby="{uid}-model"
      disabled={spawn.spawning}
      hidden={spawn.resume !== undefined}
    >
      <legend class="hp-label" id="{uid}-model">Model (optional)</legend>
      <div hidden={catalog === undefined && !catalogLate.current}>
        <!-- Another machine starts the picker at its root list. -->
        {#key spawn.machineId}
          <ModelPicker
            bind:this={modelPicker}
            heading="h3"
            rootTitle="Model"
            effort={false}
            defaultLabel="Host default"
            catalog={pickerCatalog}
            pending={catalogWaiting}
            schedule={spawn.schedule}
            now={spawn.now}
            inline
            onPick={pickModel}
          />
        {/key}
      </div>
      <TextField
        label="Model id"
        class="mono"
        bind:value={spawn.model}
        placeholder="Leave empty for the default"
        spellcheck={false}
        autocomplete="off"
        autocapitalize="off"
        hint={catalogWaiting
          ? "Type a model id, or leave it empty for the host default."
          : catalog
            ? "Pick a role or model above, or type a model id. Leave it empty for the host default."
            : "This device has no model list for this machine yet; it saves one when a session there reports its models. Type a model id, or leave it empty for the host default."}
      />
    </fieldset>

    <div>
      <NativeSelect
        label="Effort"
        items={EFFORT_CHOICES}
        value={spawn.effort}
        disabled={spawn.spawning}
        aria-describedby="{uid}-effort-hint"
        onchange={(event) => spawn.setEffort(event.currentTarget.value)}
      />
      <p class="hint hp-caption" id="{uid}-effort-hint">
        Starts at your Settings default. A role you pick brings its own effort.
      </p>
    </div>

    <div>
      <NativeSelect
        id={approvalId}
        label="Approval mode"
        items={APPROVAL_CHOICES}
        value={spawn.approval}
        disabled={spawn.spawning}
        aria-describedby="{uid}-approval-hint"
        onchange={(event) => spawn.setApproval(event.currentTarget.value)}
      />
      <p class="hint hp-caption" id="{uid}-approval-hint">{APPROVAL_MODE_HINTS[spawn.approval]}</p>
    </div>

    <!-- Only where the machine's agent can start a session this way; a
         resume keeps the stored session's own state. -->
    {#if spawn.startOffered}
      <div class="start-in">
        <NativeSelect
          label="Start in"
          items={[
            { value: "normal", label: "Normal" },
            { value: "plan", label: "Plan mode" },
            { value: "goal", label: "Goal" },
          ]}
          value={spawn.startIn}
          disabled={spawn.spawning}
          aria-describedby="{uid}-start-hint"
          onchange={(event) => spawn.setStartIn(event.currentTarget.value)}
        />
        <p class="hint hp-caption" id="{uid}-start-hint">
          {spawn.startIn === "plan"
            ? "The session plans before it changes anything."
            : spawn.startIn === "goal"
              ? "The session starts working toward the objective as soon as it opens."
              : ""}
        </p>
        {#if spawn.startIn === "goal"}
          <TextArea
            label="Objective"
            bind:value={() => spawn.objective, (value) => (spawn.objective = value)}
            rows={2}
            maxRows={6}
            required
            disabled={spawn.spawning}
            hint="What the session should achieve. Required to start on a goal."
          />
        {/if}
      </div>
    {/if}

    {#if spawn.spawnTargets}
      <div>
        <NativeSelect
          label="Open in"
          items={openInChoices(spawn.spawnTargets.available)}
          value={spawn.openIn}
          disabled={spawn.spawning}
          aria-describedby="{uid}-open-in-hint"
          onchange={(event) => spawn.setOpenIn(event.currentTarget.value)}
        />
        <p class="hint hp-caption" id="{uid}-open-in-hint">{openInHint}</p>
      </div>
    {/if}
  </form>
</Dialog>

<style>
  .form {
    display: grid;
    gap: var(--space-5);
    min-width: 0;
  }
  fieldset {
    display: grid;
    gap: var(--space-3);
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    padding: 0;
    margin-bottom: var(--space-3);
  }
  /* Paths and model ids are identifiers. */
  .form :global(.mono) {
    font-family: var(--mono);
  }
  .hint {
    margin: var(--space-2) 0 0;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .hint:empty {
    display: none;
  }
  /* The objective sits under Start in and its hint. */
  .start-in {
    display: grid;
    gap: var(--space-3);
  }
  .start-in .hint {
    margin: 0;
  }
  .resume {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--border);
  }
  .resume-copy {
    flex: 1 1 220px;
    margin: 0;
    color: var(--muted);
  }
  /* One line for progress and failures alike, so it stays neutral: the text
     carries the meaning, never the colour. */
  .status {
    flex: 1 0 100%;
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-left: 2px solid var(--text);
    background: var(--surface-hover);
    font-size: var(--type-caption);
    overflow-wrap: anywhere;
  }
  .status:empty {
    display: none;
  }
</style>
