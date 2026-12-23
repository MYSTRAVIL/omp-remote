<script lang="ts">
  // A session's pending questions and approvals, below its transcript; the
  // contract is in interaction-view.ts. Hidden while nothing waits.
  import type { InteractionFrame, InteractionResponse } from "@omp-remote/protocol";
  import { flushSync, onDestroy, untrack } from "svelte";
  import { SvelteMap, SvelteSet } from "svelte/reactivity";
  import { tracker } from "../tracker.svelte";
  import Interaction from "./Interaction.svelte";
  import { HOLD_MS, type InteractionQueueProps } from "./interaction-view";

  let {
    pending,
    newest,
    ended = false,
    holding = $bindable(false),
    schedule,
    chat,
    asks,
    machineId,
    onreply,
    onOverlay,
    onfocuslost,
  }: InteractionQueueProps = $props();
  const uid = $props.id();
  const headingId = `${uid}-heading`;

  /** How an ask of several questions shows, read again on each Settings change. */
  const trackChat = $derived(tracker(chat));
  const layout = $derived.by(() => {
    trackChat();
    return chat.questionLayout;
  });

  /** Requests whose answer went; their cards leave before the store drops them. */
  const sent = new SvelteSet<string>();
  /** The requests still asked here, in the store's order. */
  const live = $derived(pending.filter((request) => !sent.has(request.id)));

  /** The only card shown, answered: it keeps its place while the answer goes
   *  (`went` false) and then until the next request takes the place, the
   *  transcript moves on from `newest`, the session ends, or `HOLD_MS`
   *  passes. omp asks each question of an ask as its own request, so the
   *  next part arrives a round trip after the answer. `dropped`: the store
   *  no longer has the request, so one with its id is asked again. */
  let held = $state.raw<
    | { request: InteractionFrame; place: string; newest: string | undefined; went: boolean; dropped: boolean }
    | undefined
  >();
  /** Cancels the hold's timer. */
  let cancelHold: (() => void) | undefined;
  onDestroy(() => cancelHold?.());
  /** The place a request took over from an answered card, by request id. */
  const places = new SvelteMap<string, string>();

  /** The cards shown, each in its place: a keyed block that stays in the DOM
   *  while the request in it changes. */
  const slots = $derived.by(() => {
    const shown = live.map((request) => ({ request, place: places.get(request.id) ?? request.id, held: false }));
    const [first, ...rest] = shown;
    if (held !== undefined && first === undefined) return [{ request: held.request, place: held.place, held: true }];
    // The next request takes the answered card's place.
    const placed = held !== undefined && first !== undefined ? [{ ...first, place: held.place }, ...rest] : shown;
    // A request that comes back after another took its place gets a new one.
    const used = new Set<string>();
    return placed.map((slot) => {
      let place = slot.place;
      while (used.has(place)) place = `${place}+`;
      used.add(place);
      return place === slot.place ? slot : { ...slot, place };
    });
  });
  let list = $state<HTMLElement | null>(null);

  function endHold(): void {
    cancelHold?.();
    cancelHold = undefined;
    held = undefined;
  }

  // The owner shows the session as still asking while a card holds its place.
  $effect.pre(() => {
    holding = held !== undefined;
  });

  // The hold ends when the session moves on or ends.
  $effect.pre(() => {
    const hold = held;
    if (hold !== undefined && (ended || (hold.went && newest !== hold.newest))) untrack(endHold);
  });

  // The hold follows the store. The next request takes the answered card's
  // place for good; the answered one asked again after the store dropped it
  // is answerable where it stood. Until the store drops it, it is the same
  // request, whatever the order the store's redraw and the answer land in.
  // A request that shows beside the answered one while its answer goes keeps
  // its own card: the hold ends and nothing moves.
  $effect.pre(() => {
    const hold = held;
    if (hold === undefined) return;
    const asked = pending.some((request) => request.id === hold.request.id);
    const first = live[0];
    const beside = live.length > 1;
    untrack(() => {
      if (first !== undefined && (first.id !== hold.request.id || hold.dropped)) {
        if (first.id !== hold.place) places.set(first.id, hold.place);
        endHold();
      } else if (beside) endHold();
      else if (!asked && !hold.dropped) held = { ...hold, dropped: true };
    });
  });

  /** Send `request`'s answer. The only card shown keeps its place meanwhile,
   *  as the store drops the request once the answer went. */
  async function reply(request: InteractionFrame, response: InteractionResponse): Promise<boolean> {
    if (held === undefined && !ended && live.length === 1 && live[0]?.id === request.id)
      held = { request, place: places.get(request.id) ?? request.id, newest, went: false, dropped: false };
    let went = false;
    try {
      went = await onreply(request.sessionId, request.id, response);
    } finally {
      const hold = held;
      if (hold !== undefined && hold.request === request && !hold.went) {
        if (went && !ended && newest === hold.newest) {
          held = { ...hold, went: true };
          cancelHold = schedule(endHold, HOLD_MS);
        } else endHold();
      }
    }
    return went;
  }

  /** Focus was in a card that is about to leave. */
  let focusLeaves = false;

  // Before the cards change: forget sent requests and places the store
  // dropped (one that comes back is asked again), and note whether focus is
  // in a card that goes.
  $effect.pre(() => {
    const ids = new Set(pending.map((request) => request.id));
    const kept = new Set(slots.map((slot) => slot.request.id));
    // Read here, so an answer marked sent after the store dropped it is forgotten too.
    const dropped = [...sent].filter((id) => !ids.has(id));
    untrack(() => {
      for (const id of dropped) sent.delete(id);
      for (const id of places.keys()) if (!ids.has(id)) places.delete(id);
      const card = document.activeElement?.closest<HTMLElement>(".interaction-card");
      const id = card && list?.contains(card) ? card.dataset.interactionId : undefined;
      if (id !== undefined && !kept.has(id)) focusLeaves = true;
    });
  });

  // After: focus moves to the first card left, or out to the owner.
  $effect(() => {
    void slots;
    if (!focusLeaves) return;
    focusLeaves = false;
    untrack(() => {
      const first = firstCard();
      if (first) first.focus({ preventScroll: true });
      else onfocuslost?.();
    });
  });

  export function focusFirst(): void {
    flushSync();
    const first = firstCard();
    first?.scrollIntoView({ block: "start" });
    first?.focus({ preventScroll: true });
  }

  export function firstCard(): HTMLElement | null | undefined {
    return list?.querySelector<HTMLElement>(".interaction-card");
  }

  /** An answered card that holds its place has nothing left to lose. */
  export function hasDraft(): boolean {
    if (list?.querySelector(".interaction-card:not(.is-held) .ask-form[data-draft]")) return true;
    return [
      ...(list?.querySelectorAll<HTMLTextAreaElement>(".interaction-card:not(.is-held) textarea.question-input") ?? []),
    ].some((box) => box.value.trim().length > 0);
  }
</script>

<!-- Requests attach to the transcript without turning the whole feed into cards. -->
<section class="interaction-queue" aria-labelledby={headingId} hidden={slots.length === 0}>
  <h2 class="queue-heading hp-label" id={headingId}>Needs your attention · {slots.length}</h2>
  <div class="interaction-list" bind:this={list}>
    {#each slots as slot (slot.place)}
      <div class="interaction-slot">
        {#key slot.request.id}
          <Interaction
            request={slot.request}
            held={slot.held}
            {layout}
            {asks}
            {machineId}
            followup={slot.place !== slot.request.id}
            onreply={(response) => reply(slot.request, response)}
            onsent={() => sent.add(slot.request.id)}
            {onOverlay}
          />
        {/key}
      </div>
    {/each}
  </div>
</section>

<style>
  .interaction-queue {
    margin-top: var(--space-10);
    padding-top: var(--space-6);
    border-top: 1px solid var(--border);
  }
  .queue-heading {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    margin: 0 0 var(--space-5);
    color: var(--text);
  }
  .queue-heading::before {
    content: "";
    flex: 0 0 4px;
    width: 4px;
    height: 13px;
    background: var(--warn);
  }
  .interaction-list {
    display: grid;
    gap: var(--space-6);
  }
  /* A card's place: it stays while the request in it changes. */
  .interaction-slot {
    display: grid;
    min-width: 0;
  }
  @media (forced-colors: active) {
    .queue-heading::before {
      forced-color-adjust: none;
      background: Highlight;
    }
  }
</style>
