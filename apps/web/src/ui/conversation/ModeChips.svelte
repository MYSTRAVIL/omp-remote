<script lang="ts">
  // The session's built-in omp modes before the model chip: Plan while it is
  // on, one tap to leave it (the composer's + menu enters it), Precise while
  // it is on, one tap to leave it (only the desk enters it), and while a
  // goal runs (or is paused) Goal, which opens the goal: its objective,
  // tokens, time, and Pause or Resume and Drop. A switch only asks: the chip
  // waits (dimmed, busy) until the session's next `modes` frame shows what it
  // is now, or the host refuses and the transcript says why. Where omp does
  // not let the phone switch modes, or its settings turn a mode off, the
  // chips show the state and offer nothing.
  //
  // A mode that is on, or that a switch is entering, leads the row, then the
  // model chip and the rest (`children`), which a narrow phone scrolls. A chip
  // goes only when the session's `modes` frame confirms the switch, never on
  // the tap, so it stays under the finger.
  import { Button, Dialog } from "@mystravil/hardpoint";
  import { type Snippet, untrack } from "svelte";
  import type { ModeChange, ModeRequest, SessionModes } from "../../core/transcript";
  import ConfirmDialog from "../dialogs/ConfirmDialog.svelte";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import type { ControlHandlers } from "../handlers";
  import { formatTokens, notSent } from "./composer";
  import { CHANGE_EXPIRES_MS } from "./pending-changes";
  import { elapsedText } from "./running-work";

  interface Props {
    sessionId: string;
    /** The session has ended or cannot be reached: nothing switches. */
    locked: boolean;
    /** Off screen: the goal and its confirm close. */
    visible: boolean;
    /** Undefined until the session reports its modes: no chips yet. */
    modes: SessionModes | undefined;
    /** The switch waiting on the session, from the store. */
    modeChange: ModeChange | undefined;
    /** The session's bridge takes `setMode` and omp lets it switch. */
    controllable: boolean;
    handlers: ControlHandlers;
    /** Say something on the composer's status line. */
    onstatus: (text: string) => void;
    /** The model chip and what follows it. */
    children: Snippet;
  }

  let { sessionId, locked, visible, modes, modeChange, controllable, handlers, onstatus, children }: Props = $props();

  const goalSheet = new DialogState((close) => handlers.onOverlay(close));
  const dropConfirm = new DialogState((close) => handlers.onOverlay(close));

  /** Bumped when a waiting switch passes its time, so it stops showing. */
  let expiredTick = $state(0);
  /** The switch still shown waiting: one past its time no longer is. */
  const waiting = $derived.by(() => {
    void expiredTick;
    return modeChange !== undefined && Date.now() - modeChange.at < CHANGE_EXPIRES_MS ? modeChange : undefined;
  });
  const waitingLabel = $derived(waiting === undefined ? undefined : pendingLabel(waiting.request));

  const plan = $derived(modes?.plan.status ?? "inactive");
  /** Precise mode is on (omp 19.6+; an older session never says so). */
  const preciseOn = $derived(modes?.precise?.status === "active");
  const preciseWaiting = $derived(waiting?.request.mode === "precise");
  const goal = $derived(modes?.goal ?? { status: "inactive" as const });
  const planWaiting = $derived(waiting?.request.mode === "plan");
  const goalWaiting = $derived(waiting?.request.mode === "goal");
  const canSwitch = $derived(modes !== undefined && controllable && !locked && handlers.onSetMode !== undefined);
  /** A mode omp's settings turn off offers no switch; it shows only while it is on. */
  const planSwitch = $derived(canSwitch && modes?.plan.available !== false);
  const goalSwitch = $derived(canSwitch && modes?.goal.available !== false);
  const showGoal = $derived(goal.status !== "inactive" || goalWaiting);
  /** Plan is on (or paused). */
  const planOn = $derived(plan !== "inactive");
  /** Plan's chip shows while plan is on and while a switch to it waits, as Goal's does. */
  const showPlan = $derived(planOn || planWaiting);

  // A switch nothing answered in time stops waiting, and the user hears so.
  $effect(() => {
    const change = modeChange;
    if (change === undefined) return;
    const left = change.at + CHANGE_EXPIRES_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => {
      expiredTick += 1;
      onstatus(`${pendingLabel(change.request).replace(/…$/, "")} did not show up. Check the conversation, then try again.`);
    }, left);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!visible || locked)
      untrack(() => {
        goalSheet.close();
        dropConfirm.close();
      });
  });

  function pendingLabel(request: ModeRequest): string {
    if (request.mode === "plan") return request.action === "enter" ? "Entering plan mode…" : "Leaving plan mode…";
    if (request.mode === "precise") return "Leaving precise mode…";
    switch (request.action) {
      case "enter":
        return "Starting the goal…";
      case "pause":
        return "Pausing the goal…";
      case "resume":
        return "Resuming the goal…";
      case "drop":
        return "Dropping the goal…";
    }
  }

  /**
   * Ask the session to switch; true once its host has the request. The
   * chips show it waiting until the session answers. A request that could
   * not go says so on the status line.
   */
  export async function switchMode(request: ModeRequest): Promise<boolean> {
    const onSetMode = handlers.onSetMode;
    const switchable = request.mode === "plan" ? planSwitch : request.mode === "goal" ? goalSwitch : canSwitch;
    if (!switchable || onSetMode === undefined) return false;
    if (waiting !== undefined) {
      onstatus(`${waitingLabel ?? "A mode change is on its way."} Wait for the session to show it.`);
      return false;
    }
    let sent = false;
    try {
      sent = await onSetMode(sessionId, request);
    } catch {
      sent = false;
    }
    if (!sent) onstatus(notSent(NOT_SENT[request.mode]));
    return sent;
  }

  export function openGoal(): void {
    if (showGoal) goalSheet.show();
  }

  /** What a switch that could not go was, on the status line. */
  const NOT_SENT: Record<ModeRequest["mode"], string> = {
    plan: "Plan mode change",
    precise: "Precise mode change",
    goal: "Goal change",
  };

  function togglePlan(): void {
    void switchMode({ mode: "plan", action: plan === "inactive" ? "enter" : "exit" });
  }

  function drop(): void {
    dropConfirm.close();
    goalSheet.close();
    void switchMode({ mode: "goal", action: "drop" });
  }

  const tokens = $derived.by(() => {
    if (goal.tokensUsed === undefined) return undefined;
    const used = formatTokens(goal.tokensUsed);
    return goal.tokenBudget === undefined ? `${used} used` : `${used} of ${formatTokens(goal.tokenBudget)}`;
  });
  const time = $derived(goal.timeUsedSeconds === undefined ? undefined : elapsedText(goal.timeUsedSeconds * 1000));
  const goalState = $derived(goalWaiting && waitingLabel ? waitingLabel : goal.status === "paused" ? "Paused" : "Running");
</script>

{#if canSwitch && (preciseOn || preciseWaiting)}
  <button
    type="button"
    class={["chip", "mode", "hp-focus-inset", preciseOn && "active", preciseWaiting && "is-pending"]}
    disabled={waiting !== undefined}
    aria-pressed={preciseOn ? "true" : "false"}
    aria-busy={preciseWaiting ? "true" : "false"}
    title={preciseWaiting ? waitingLabel : "Precise mode is on. Tap to leave it."}
    onclick={() => void switchMode({ mode: "precise", action: "exit" })}>Precise</button
  >
{:else if preciseOn}
  <span class={["chip", "mode", "static", "active"]} title="Precise mode is on.">Precise</span>
{/if}
{#if showGoal}
  <button
    type="button"
    class={["chip", "mode", "hp-focus-inset", goal.status === "active" && "active", goalWaiting && "is-pending"]}
    aria-busy={goalWaiting ? "true" : "false"}
    aria-haspopup="dialog"
    title={goalWaiting ? waitingLabel : `Goal ${goal.status === "paused" ? "paused" : "running"}. Tap for details.`}
    onclick={() => goalSheet.show()}>Goal{goal.status === "paused" ? " · paused" : ""}</button
  >
{/if}
{#if planSwitch && showPlan}
  <button
    type="button"
    class={["chip", "mode", "hp-focus-inset", plan === "active" && "active", planWaiting && "is-pending"]}
    disabled={waiting !== undefined}
    aria-pressed={planOn ? "true" : "false"}
    aria-busy={planWaiting ? "true" : "false"}
    title={planWaiting ? waitingLabel : `Plan mode is ${plan === "active" ? "on" : "paused"}. Tap to leave it.`}
    onclick={togglePlan}>Plan{plan === "paused" ? " · paused" : ""}</button
  >
{:else if planOn}
  <span class={["chip", "mode", "static", plan === "active" && "active"]} title="Plan mode is {plan === 'active' ? 'on' : 'paused'}."
    >Plan{plan === "paused" ? " · paused" : ""}</span
  >
{/if}
{@render children()}

<Dialog bind:open={goalSheet.open} title="Goal" closeLabel="Close goal">
  <div class="goal">
    <p class="goal-state" role="status" aria-busy={goalWaiting ? "true" : "false"}>{goalState}</p>
    {#if goal.objective}
      <p class="goal-objective">{goal.objective}</p>
    {/if}
    <dl class="goal-figures">
      {#if tokens !== undefined}
        <dt class="hp-label">Tokens</dt>
        <dd class="hp-num">{tokens}</dd>
      {/if}
      {#if time !== undefined}
        <dt class="hp-label">Time</dt>
        <dd class="hp-num">{time}</dd>
      {/if}
    </dl>
    {#if !canSwitch}
      <p class="goal-note hp-caption">omp does not let the phone change this session's modes.</p>
    {:else if !goalSwitch}
      <p class="goal-note hp-caption">Goal mode is off in this session's omp settings.</p>
    {/if}
  </div>
  {#snippet actions({ close })}
    {#if goalSwitch && goal.status !== "inactive"}
      <Button
        variant="secondary"
        tone="danger"
        disabled={waiting !== undefined}
        onclick={() => dropConfirm.show()}>Drop</Button
      >
      {#if goal.status === "paused"}
        <Button
          variant="primary"
          disabled={waiting !== undefined}
          onclick={() => void switchMode({ mode: "goal", action: "resume" })}>Resume</Button
        >
      {:else}
        <Button
          variant="primary"
          disabled={waiting !== undefined}
          onclick={() => void switchMode({ mode: "goal", action: "pause" })}>Pause</Button
        >
      {/if}
    {:else}
      <Button variant="secondary" onclick={close}>Close</Button>
    {/if}
  {/snippet}
</Dialog>

<ConfirmDialog
  dialog={dropConfirm}
  title="Drop the goal"
  action="Drop"
  detail="The session stops working toward this goal. Its conversation stays."
  onconfirm={drop}
/>

<style>
  /* The model chip's control style (ComposerChips), at the chips' height. */
  .chip {
    display: inline-flex;
    flex: none;
    align-items: center;
    box-sizing: border-box;
    min-height: var(--control-height);
    margin: 0;
    padding: var(--space-1) var(--space-2);
    border: 1px solid var(--border-control);
    background: transparent;
    color: var(--muted);
    font: var(--type-dense) / 20px var(--sans);
    white-space: nowrap;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .chip.active {
    border-color: var(--accent);
    color: var(--text);
  }
  .chip.static {
    border-style: dashed;
    cursor: default;
  }
  .chip.is-pending {
    opacity: 0.6;
    cursor: progress;
  }
  .chip:disabled:not(.is-pending) {
    color: var(--muted);
    cursor: not-allowed;
  }
  @media (hover: hover) and (pointer: fine) {
    button.chip:not(:disabled):hover {
      background: var(--surface-hover);
    }
  }
  button.chip:not(:disabled):active {
    background: var(--surface-raised);
  }

  .goal {
    display: grid;
    gap: var(--space-3);
  }
  .goal-state {
    margin: 0;
    color: var(--muted);
    font-size: var(--type-caption);
  }
  .goal-objective {
    margin: 0;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .goal-figures {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--space-1) var(--space-4);
    margin: 0;
  }
  .goal-figures dt {
    color: var(--muted);
  }
  .goal-figures dd {
    margin: 0;
  }
  .goal-note {
    margin: 0;
    color: var(--muted);
  }
</style>
