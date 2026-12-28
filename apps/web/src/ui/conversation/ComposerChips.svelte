<script lang="ts">
  // The composer's model chip, which opens the Model and effort sheet: the
  // shared picker, then fast mode, Compact, and what the context and the
  // prompt cache hold. A change goes to the host and waits, shown on the chip
  // or its switch, until the session's own state shows it, the host refuses
  // it, or it expires (pending-changes.ts). While the session's catalog is on its way
  // the model chip shows no model, then a skeleton once the wait lasts.
  import { Button, Dialog, Skeleton, Switch, delayed } from "@mystravil/hardpoint";
  import { onDestroy, untrack } from "svelte";
  import type { SessionCatalog } from "../../core/store";
  import ConfirmDialog from "../dialogs/ConfirmDialog.svelte";
  import ModelPicker from "../dialogs/ModelPicker.svelte";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import type { ModelPick } from "../dialogs/model-pick";
  import type { ControlHandlers } from "../handlers";
  import { type ComposerModel, type ContextUse, formatTokens, notSent } from "./composer";
  import { type ChangeKind, PendingChanges } from "./pending-changes";

  interface Props {
    sessionId: string;
    /** The session has ended or cannot be reached: the chips are disabled and nothing waits. */
    locked: boolean;
    /** Off screen: the sheet closes. */
    visible: boolean;
    catalog: SessionCatalog;
    model: ComposerModel;
    fastMode: boolean | undefined;
    cache?: string | undefined;
    context: ContextUse;
    /** The session says it compacts now (`StateFrame.busy`). */
    hostCompacting: boolean;
    /** A signature of the transcript's control errors; see `ComposerProps.controlErrors`. */
    controlErrors: string;
    handlers: ControlHandlers;
    /** Say something on the composer's status line. */
    onstatus: (text: string) => void;
    /** What Compact shows while it waits, for the composer's notice; undefined while nothing waits. */
    compacting?: string | undefined;
  }

  let {
    sessionId,
    locked,
    visible,
    catalog,
    model,
    fastMode,
    cache,
    context,
    hostCompacting,
    controlErrors,
    handlers,
    onstatus,
    compacting = $bindable(),
  }: Props = $props();

  /** What each change shows while it waits for the session. */
  let waiting = $state<Partial<Record<ChangeKind, string>>>({});
  const changes = new PendingChanges(
    () => {
      waiting = {
        model: changes.label("model"),
        effort: changes.label("effort"),
        fast: changes.label("fast"),
        compact: changes.label("compact"),
      };
      compacting = waiting.compact;
    },
    (_kind, label) =>
      onstatus(`${label.replace(/…$/, "")} did not show up. Check the conversation, then try again.`),
  );
  // A change still out when the composer goes has nobody left to tell.
  onDestroy(() => changes.dispose());

  const sheet = new DialogState((close) => handlers.onOverlay(close));
  const confirm = new DialogState((close) => handlers.onOverlay(close));

  const pct = $derived(context.pct === undefined ? undefined : Math.round(context.pct));
  const readout = $derived(
    pct === undefined
      ? ""
      : context.tokens !== undefined && context.window !== undefined
        ? `${pct}% · ${formatTokens(context.tokens)}/${formatTokens(context.window)}`
        : `${pct}% context`,
  );
  const chipWaiting = $derived(waiting.model ?? waiting.effort);
  /** The catalog has been on its way past the skeleton delay (`delayed`, on
   *  the handlers' clock): a skeleton that showed stays the skeleton hold,
   *  even if it lands sooner. */
  const modelLate = delayed(() => model.pending, {
    schedule: untrack(() => handlers.schedule),
    now: untrack(() => handlers.now),
  });
  /** The chip has no model to show yet. */
  const modelPending = $derived(model.pending || modelLate.current);

  /** What the session shows now, for the waiting changes to settle against. */
  let shown: { modelId?: string; effort?: string; fast?: boolean; context?: string; compacting?: boolean } = {};
  /** The session was at the compaction asked for here. */
  let compactSeen = false;
  $effect(() => {
    const now = {
      modelId: model.modelId,
      effort: model.effort,
      fast: fastMode,
      context: pct === undefined ? undefined : `${pct}|${context.tokens ?? ""}`,
      compacting: hostCompacting,
    };
    untrack(() => {
      shown = now;
      if (now.compacting) compactSeen = true;
      changes.check();
    });
  });

  // A new control error means the host refused a change still waiting.
  let errorSignature: string | undefined;
  $effect(() => {
    const signature = controlErrors;
    untrack(() => {
      const previous = errorSignature;
      errorSignature = signature;
      if (previous === undefined || previous === signature || !changes.busy) return;
      changes.clear();
      onstatus("The host refused that change. The reason is above.");
    });
  });

  // An ended session takes no change; nothing it asked for is coming back.
  $effect(() => {
    if (locked) untrack(() => changes.clear());
  });

  $effect(() => {
    if (!visible) untrack(() => sheet.close());
  });

  /** A change went out: if it could not be sent, nothing is coming back to wait for. */
  async function sendChange(kind: ChangeKind, sent: Promise<boolean>): Promise<void> {
    let taken = false;
    try {
      taken = await sent;
    } catch {
      taken = false;
    }
    if (taken) return;
    changes.clear(kind);
    onstatus(notSent("Change"));
  }

  /** A sheet pick applies to this session and closes the sheet. */
  function applyPick(pick: ModelPick): void {
    sheet.close();
    const setModel = (modelId: string, name: string): void => {
      changes.start("model", `Switching to ${name}…`, () => shown.modelId === modelId);
      void sendChange("model", handlers.onSetModel(sessionId, modelId));
    };
    const setEffort = (level: string): void => {
      changes.start("effort", `Setting effort ${level}…`, () => shown.effort === level);
      void sendChange("effort", handlers.onSetThinkingLevel(sessionId, level));
    };
    switch (pick.kind) {
      case "role":
        setModel(pick.role.modelId, pick.role.modelName ?? pick.role.modelId);
        if (pick.role.effort) setEffort(pick.role.effort);
        break;
      case "model":
        setModel(pick.model.id, pick.model.name);
        break;
      case "effort":
        setEffort(pick.level);
        break;
      case "default":
        // Not offered here: a running session has no host default to return to.
        break;
    }
  }

  function setFast(want: boolean): void {
    if (fastMode === undefined || fastMode === want || changes.label("fast")) return;
    changes.start("fast", want ? "Turning fast mode on…" : "Turning fast mode off…", () => shown.fast === want);
    void sendChange("fast", handlers.onServiceTier(sessionId, want));
  }

  /** Compact asks first, from its own dialog; the sheet closes. */
  function askCompact(): void {
    sheet.close();
    confirm.show();
  }

  /** Compact the session, once confirmed (or chosen as `/compact`, the
   *  user's own deliberate choice); it waits for the session to end its
   *  compaction, or from a host that does not say it compacts, for the
   *  context to change. */
  export function compact(): void {
    confirm.close();
    if (changes.label("compact")) return;
    const before = shown.context;
    compactSeen = shown.compacting === true;
    changes.start(
      "compact",
      "Compacting context…",
      () => !shown.compacting && (compactSeen || shown.context !== before),
      () => shown.compacting === true,
    );
    void sendChange("compact", handlers.onCompact(sessionId));
  }

  /** Open the Model and effort sheet (`/model`, `/effort`). */
  export function openSheet(): void {
    if (!locked) sheet.show();
  }
</script>

<button
  type="button"
  class={["chip", "model-chip", "hp-focus-inset", chipWaiting !== undefined && "is-pending"]}
  disabled={locked}
  title={modelPending ? undefined : model.provider ? `${model.label} · ${model.provider}` : model.label}
  aria-busy={chipWaiting !== undefined || modelPending ? "true" : "false"}
  aria-label={chipWaiting
    ? `Change model. ${chipWaiting}`
    : modelPending
      ? "Change model."
      : `Change model. Currently: ${model.label}${fastMode ? ", fast mode" : ""}.`}
  onclick={() => {
    if (!locked) sheet.show();
  }}
  ><span class="name"
    >{#if chipWaiting !== undefined}{chipWaiting}{:else if modelPending}<Skeleton width="10ch" />{:else}{#if fastMode}<span class="bolt" title="Fast mode is on" aria-hidden="true">⚡</span>{/if}{model.label}{/if}</span
  >{#if pct !== undefined}<span class="context" title="{pct}% of the context window used">{pct}%</span>{/if}</button
>

<Dialog bind:open={sheet.open} title="Model and effort" closeLabel="Close model selection">
  <ModelPicker
    heading="h3"
    rootTitle="Model and effort"
    effort
    inline
    {catalog}
    pending={model.pending}
    schedule={handlers.schedule}
    now={handlers.now}
    onPick={applyPick}
    rootEnd={sessionRows}
  />
</Dialog>

{#snippet sessionRows()}
  {#if fastMode !== undefined}
    <div class="fast">
      <Switch
        label="Fast mode"
        hint={waiting.fast ?? "Faster replies at a higher price."}
        disabled={locked || waiting.fast !== undefined}
        aria-busy={waiting.fast !== undefined ? "true" : "false"}
        bind:checked={() => fastMode === true, setFast}
      />
    </div>
  {/if}
  <div class="compact">
    <Button variant="secondary" disabled={waiting.compact !== undefined} onclick={askCompact}
      >Compact context</Button
    >
    {#if pct !== undefined}
      <p class="readout hp-caption">{readout}</p>
    {/if}
    {#if cache}
      <p class="readout cache hp-caption">{cache}</p>
    {/if}
  </div>
{/snippet}

<ConfirmDialog
  dialog={confirm}
  title="Compact context"
  action="Compact"
  detail="Compacting summarizes the conversation to free up context. A turn in progress stops, and it cannot be undone."
  onconfirm={compact}
/>

<style>
  /* Our own chips, in Hardpoint's control style: a 3:1 boundary, square,
     36px on fine pointers and 44px on coarse. */
  .chip {
    display: inline-flex;
    align-items: center;
    box-sizing: border-box;
    min-height: var(--control-height);
    margin: 0;
    border: 1px solid var(--border-control);
    background: transparent;
    color: var(--text);
    font: var(--type-dense) / 20px var(--sans);
    white-space: nowrap;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  /* At least 7.5em, and where the row scrolls sideways, as wide as its name
     or the room left in view (`--model-min`, from the composer's row). */
  .model-chip {
    flex: 1 1 auto;
    min-width: max(7.5em, var(--model-min, 0px));
    max-width: 100%;
    padding: var(--space-1) var(--space-3);
    overflow: hidden;
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .context {
    flex: none;
    color: var(--muted);
  }
  .context::before {
    content: "·";
    margin: 0 var(--space-2);
  }
  .bolt {
    margin-right: var(--space-1);
  }
  /* Waiting for the host to show its change: dimmed, with a busy cursor. */
  .chip.is-pending {
    opacity: 0.6;
    cursor: progress;
  }
  .chip:disabled {
    border-color: var(--border);
    color: var(--muted);
    cursor: not-allowed;
  }
  @media (hover: hover) and (pointer: fine) {
    .chip:not(:disabled):hover {
      background: var(--surface-hover);
    }
  }
  .chip:not(:disabled):active {
    background: var(--surface-raised);
  }

  /* Under the picker's root list: fast mode, then Compact and the readouts. */
  .fast {
    padding: var(--space-3) var(--space-3) 0;
  }
  .compact {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-3);
    padding: var(--space-3) var(--space-3) var(--space-2);
  }
  .readout {
    margin: 0;
    color: var(--muted);
  }
  .readout.cache {
    flex-basis: 100%;
  }
</style>
