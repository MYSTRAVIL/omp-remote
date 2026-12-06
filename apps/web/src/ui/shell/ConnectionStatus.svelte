<script lang="ts">
  // The relay link, always on screen: a dot and a label. Green while
  // connected, a pulsing warning while it dials or while a control frame
  // waits for the link to prove itself, still grey without a network. It is
  // always in place, so a drop moves nothing; while the link is down or in
  // doubt it is a button that redials at once. Nothing shows without a
  // relay (local dev). The dot's colour fades from one state to the next as
  // a Hardpoint progress segment lights (--dur-segment), and its pulse keeps
  // Hardpoint's live pace (--dur-pulse); reduced motion cuts both
  // (styles/app.css).
  import { type PendingClock, type PendingSchedule, delayed, skeletonDelayMs } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import { CONNECTION_STATUS_TEXT, type ConnectionStatus } from "../../core/connection-state";

  interface Props {
    /** The link now; undefined shows nothing. */
    status: ConnectionStatus | undefined;
    /** The dot, tapped while the link is down or in doubt: redial now. */
    onRetry: () => void;
    /** The dot alone, as in a session's header: the label stays for screen readers and the tooltip. */
    dotOnly?: boolean;
    /** Times the doubt's delay and hold (`ControlHandlers.schedule`); the window's timer when undefined. */
    schedule?: PendingSchedule | undefined;
    /** The clock `schedule` runs on (`ControlHandlers.now`); `performance.now()` when undefined. */
    now?: PendingClock | undefined;
  }

  let { status, onRetry, dotOnly = false, schedule, now }: Props = $props();

  // A control frame waits while the link proves itself (`holdsControls`):
  // after a quiet spell that is a round trip on a send. A lost link often
  // comes back within a moment too, as when a phone returns from the
  // background. A dot that shows Connected keeps showing it until either
  // doubt lasts past Hardpoint's skeleton delay, and then says so for the
  // skeleton hold, so a quick answer or redial never flickers it. Coming from
  // a down link (offline), or drawn while the link is already in doubt, it
  // says so at once: Connected would be wrong there. The first dial of a
  // sign-in has no earlier state to keep showing, and a phone that opens the
  // app usually connects within a moment: the dot says Connecting only once
  // the dial lasts past the same delay (then holds it), and until then holds
  // its place without drawing. Offline shows at once.
  /** The status before the last change, and the last one, as the delay reads them. */
  let before: ConnectionStatus | undefined;
  let last: ConnectionStatus | undefined;
  /** The doubt the dot last had, which the hold keeps on screen after the link answered. */
  let doubted: "checking" | "connecting" | "reconnecting" = "checking";
  $effect.pre(() => {
    const next = status;
    untrack(() => {
      before = last;
      last = next;
      if (next === "checking" || next === "connecting" || next === "reconnecting") doubted = next;
    });
  });
  // The timer is made once: the clock it runs on is the one first given.
  const doubt = delayed(() => status === "checking" || status === "connecting" || status === "reconnecting", {
    delay: () => (before === "connected" || status === "connecting" ? skeletonDelayMs : 0),
    schedule: untrack(() => schedule),
    now: untrack(() => now),
  });
  const shown = $derived.by<ConnectionStatus | undefined>(() => {
    if (status === "connecting") return doubt.current ? "connecting" : undefined;
    if (status === "checking" || status === "reconnecting" || status === "connected")
      return doubt.current ? doubted : "connected";
    return status;
  });
  /** The first dial has not lasted yet: the dot keeps its box, so nothing moves when it shows. */
  const quiet = $derived(status === "connecting" && shown === undefined);
</script>

{#if shown || quiet}
  {@const text = CONNECTION_STATUS_TEXT[shown ?? "connecting"]}
  {@const connected = shown === "connected"}
  <button
    type="button"
    class={["status", dotOnly && "dot-only", quiet && "is-quiet"]}
    data-state={shown ?? "quiet"}
    disabled={connected || quiet}
    aria-hidden={quiet ? "true" : undefined}
    tabindex={quiet ? -1 : undefined}
    title={quiet ? undefined : connected ? `Relay: ${text}` : `Relay: ${text} Tap to retry now.`}
    onclick={onRetry}
    ><span class="dot"></span><span class={["label", dotOnly && "hp-visually-hidden"]}>{text}</span></button
  >
{/if}

<style>
  .status {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--control-height);
    padding: 0;
    border: 0;
    background: none;
    color: var(--muted);
    font-size: var(--type-label);
    line-height: 1.4;
    white-space: nowrap;
  }
  .status:disabled {
    cursor: default;
  }
  /* The first dial before its delay: the box stays, nothing draws. */
  .status.is-quiet {
    visibility: hidden;
  }
  .status:not(:disabled) .label {
    color: var(--text);
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  .dot-only {
    position: relative;
    justify-content: center;
    min-width: var(--control-height);
  }
  .dot {
    width: 8px;
    height: 8px;
    background: var(--ok);
    transition: background-color var(--dur-segment) var(--settle);
  }
  .status[data-state="checking"] .dot,
  .status[data-state="connecting"] .dot,
  .status[data-state="reconnecting"] .dot {
    background: var(--warn);
    animation: pending-pulse var(--dur-pulse) ease-in-out infinite;
  }
  .status[data-state="offline"] .dot {
    background: var(--muted);
  }
  @media (forced-colors: active) {
    .dot {
      forced-color-adjust: none;
      border: 1px solid CanvasText;
    }
  }
</style>
