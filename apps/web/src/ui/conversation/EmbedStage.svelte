<script lang="ts">
  // A file a reply embeds, once it is here: the picture, video or sound, what
  // belongs under it, and two buttons. Note stops what plays and takes a line
  // of text; on a picture a tap marks a spot and a drag an area, on a layer of
  // its own, so the finger does not scroll the chat. Where a finger points, a
  // note fills the screen first: the picture is large, and the keyboard does
  // not push it away. The other button fills the screen without a note.
  //
  // The stage is one `<dialog>`, open in the reply and modal on the full
  // screen: nothing moves in the DOM, so a video plays on.
  import { Button } from "@mystravil/hardpoint";
  import type { EmbedOriginal } from "@omp-remote/protocol";
  import { type Snippet, flushSync, onDestroy, tick } from "svelte";
  import { NOTES_FULL, type NoteTaker, markText } from "../../core/embed-notes";
  import { DialogState, type OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Glyph from "../shell/Glyph.svelte";
  import { type Picture, type PlacedMark, type StageView, pictureBox, pictureSize } from "./embed-stage";

  interface Props {
    title: string;
    /** A line beside the buttons. */
    caption: string;
    /** How a note starts: the files, or the one that was marked, and the moment they show. */
    where(marked?: Picture): string;
    /** The picture under a point of the page; none for sound. */
    at?: (x: number) => Picture | undefined;
    /** What a picture was made from: a mark is in that one's pixels. */
    original?: (picture: Picture) => EmbedOriginal | undefined;
    /** Stops what plays, and returns what starts it again. */
    hold?: () => () => void;
    /** Keeps notes; undefined where the host is too old to say what a note names. */
    notes?: NoteTaker | undefined;
    onOverlay: OverlayOpener;
    onkeydown?: (event: KeyboardEvent) => void;
    /** The picture. */
    children: Snippet<[StageView]>;
    /** A row under it. */
    row?: Snippet;
    /** Buttons before Note. */
    buttons?: Snippet;
  }

  let {
    title,
    caption,
    where,
    at,
    original,
    hold,
    notes,
    onOverlay,
    onkeydown,
    children,
    row,
    buttons,
  }: Props = $props();

  let stage: HTMLDialogElement;
  let media: HTMLDivElement;
  let field = $state<HTMLInputElement>();
  let fillButton = $state<HTMLElement | null>(null);
  let noteButton = $state<HTMLElement | null>(null);

  // ---- The full screen -------------------------------------------------------

  /** The stage's height in the reply, which its place keeps while it is away. */
  let place = $state(0);
  /** What the keyboard leaves of the screen, where the page does not shrink for it. */
  let lifted = $state<{ top: number; height: number }>();
  const full = new DialogState(
    (close) => onOverlay(close),
    () => {
      if (noting) stopNoting();
      if (!stage.isConnected) return;
      stage.close();
      stage.setAttribute("open", "");
      place = 0;
      focusBar();
    },
  );
  onDestroy(() => {
    full.close();
    written?.();
  });

  /** Focus was in the note's form or on the full screen: the buttons take it,
   *  once they are drawn again. */
  function focusBar(): void {
    void tick().then(() => (fillButton ?? noteButton)?.focus({ preventScroll: true }));
  }

  function fill(): void {
    if (full.open) return;
    place = stage.getBoundingClientRect().height;
    full.show();
    flushSync();
    stage.close();
    stage.showModal();
    fillButton?.focus({ preventScroll: true });
  }

  $effect(() => {
    const viewport = window.visualViewport;
    if (!full.open || !viewport) return;
    const follow = (): void => {
      // A pinch makes the visual viewport smaller too.
      if (Math.abs(viewport.scale - 1) > 0.01) return;
      const covered = document.documentElement.clientHeight - viewport.height >= 1;
      lifted = covered ? { top: viewport.offsetTop, height: viewport.height } : undefined;
    };
    follow();
    viewport.addEventListener("resize", follow);
    viewport.addEventListener("scroll", follow);
    return () => {
      viewport.removeEventListener("resize", follow);
      viewport.removeEventListener("scroll", follow);
      lifted = undefined;
    };
  });

  // ---- The note --------------------------------------------------------------

  let noting = $state(false);
  let text = $state("");
  let mark = $state.raw<PlacedMark>();
  /** Bumped when the picture gets another size: its mark moves with it. */
  let resized = $state(0);
  /** The full screen was opened for the note, and goes with it. */
  let filledForNote = false;
  let release = (): void => {};
  /** Says that the note is no longer being written. */
  let written: (() => void) | undefined;
  let said = $state("");
  /** No more notes fit. */
  let refused = $state(false);

  const touch = (): boolean => window.matchMedia("(pointer: coarse)").matches;

  function startNoting(): void {
    release = hold?.() ?? (() => {});
    text = "";
    refused = false;
    mark = undefined;
    said = "";
    // First: a dialog that opens focuses its first control, and with the field
    // there the keyboard would cover a picture that has no mark yet.
    filledForNote = at !== undefined && touch() && !full.open;
    if (filledForNote) fill();
    noting = true;
    written = notes?.writing();
    flushSync();
    (at === undefined || !touch() ? field : stage)?.focus({ preventScroll: true });
  }

  function stopNoting(): void {
    noting = false;
    written?.();
    written = undefined;
    release();
    if (filledForNote) {
      filledForNote = false;
      full.close();
    } else focusBar();
  }

  function keep(event: SubmitEvent): void {
    event.preventDefault();
    const shown = mark && pictureSize(mark.on);
    const place = mark && shown ? markText(mark, mark.area, shown, { ...shown, ...sizeOf(mark.on) }) : "";
    if (!notes?.add(`${where(mark?.on)}${place}`, text)) {
      refused = true;
      return;
    }
    stopNoting();
    said = "Noted. It goes with your next message.";
  }

  function sizeOf(picture: Picture): { width: number; height: number } | undefined {
    const { width, height } = original?.(picture) ?? {};
    return width && height ? { width, height } : undefined;
  }

  $effect(() => {
    if (said === "") return;
    const timer = setTimeout(() => {
      said = "";
    }, 2500);
    return () => clearTimeout(timer);
  });

  // ---- The mark --------------------------------------------------------------

  /** How far a press moves before it draws an area, in CSS pixels. */
  let slop = 6;

  function point(event: PointerEvent, on: Picture): [number, number] {
    const box = pictureBox(on);
    const within = (value: number, most: number): number => Math.min(most, Math.max(0, value));
    return [
      within((event.clientX - box.left) / box.scale, box.width),
      within((event.clientY - box.top) / box.scale, box.height),
    ];
  }

  function press(event: PointerEvent): void {
    // The field keeps the keyboard.
    event.preventDefault();
    const on = at?.(event.clientX);
    if (!event.isPrimary || !on || pictureSize(on).width === 0) return;
    if (event.currentTarget instanceof Element) event.currentTarget.setPointerCapture(event.pointerId);
    slop = event.pointerType === "mouse" ? 6 : 12;
    const [x, y] = point(event, on);
    mark = { on, x1: x, y1: y, x2: x, y2: y, area: false };
  }

  function drag(event: PointerEvent): void {
    if (!mark || !(event.currentTarget instanceof Element) || !event.currentTarget.hasPointerCapture(event.pointerId))
      return;
    const [x2, y2] = point(event, mark.on);
    const { on, x1, y1, area } = mark;
    const far = Math.hypot(x2 - x1, y2 - y1) * pictureBox(on).scale > slop;
    mark = { on, x1, y1, x2, y2, area: area || far };
  }

  /** The mark in CSS pixels of the picture's place. */
  const spot = $derived.by(() => {
    void resized;
    if (!mark) return undefined;
    const box = pictureBox(mark.on);
    const from = media.getBoundingClientRect();
    const { x1, y1, x2, y2, area } = mark;
    const left = box.left - from.left;
    const top = box.top - from.top;
    return area
      ? {
          area,
          left: left + Math.min(x1, x2) * box.scale,
          top: top + Math.min(y1, y2) * box.scale,
          width: Math.abs(x2 - x1) * box.scale,
          height: Math.abs(y2 - y1) * box.scale,
        }
      : { area, left: left + x1 * box.scale, top: top + y1 * box.scale };
  });

  function watchSize(node: HTMLElement): () => void {
    const observer = new ResizeObserver(() => {
      resized += 1;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }
</script>

<div class="place" style:min-height={place > 0 ? `${place}px` : undefined}>
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions (keys that its own controls leave) -->
  <dialog
    bind:this={stage}
    class={["embed-stage", full.open && "is-full"]}
    open
    aria-label={title}
    style:top={lifted && `${lifted.top}px`}
    style:height={lifted && `${lifted.height}px`}
    tabindex="-1"
    onkeydown={(event) => {
      // A note names the picture that shows.
      if (!noting) onkeydown?.(event);
    }}
    oncancel={(event) => {
      event.preventDefault();
      if (noting) stopNoting();
      else full.close();
    }}
    onclose={() => {
      // The browser closed it over our heads; our own close opened it again by now.
      if (!stage.open) full.close();
    }}
  >
    <div class="media" bind:this={media} {@attach watchSize}>
      {@render children({ noting, fill })}
      {#if noting && at}
        <div class="marks" role="presentation" onpointerdown={press} onpointermove={drag}>
          {#if spot}
            <div
              class={["spot", spot.area && "is-area"]}
              style:left="{spot.left}px"
              style:top="{spot.top}px"
              style:width={spot.area ? `${spot.width}px` : undefined}
              style:height={spot.area ? `${spot.height}px` : undefined}
            ></div>
          {/if}
        </div>
      {/if}
    </div>
    {#if noting}
      <form class="remark" onsubmit={keep}>
        {#if refused}
          <p class="hint hp-caption" role="alert">{NOTES_FULL}</p>
        {:else if at}<p class="hint hp-caption">{mark ? "Marked. Tap or drag again to move it." : "Tap a spot or drag over an area to mark it."}</p>{/if}
        <input
          bind:this={field}
          bind:value={text}
          class="field"
          type="text"
          placeholder="Note"
          aria-label="Note on {title}"
          autocomplete="off"
          maxlength="1500"
          enterkeyhint="done"
          onkeydown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            stopNoting();
          }}
        />
        <Button type="button" variant="tertiary" onclick={stopNoting}>Cancel</Button>
        <Button type="submit" variant="primary">Add</Button>
      </form>
    {:else}
      {@render row?.()}
      <div class="bar">
        <p class="embed-caption hp-caption" role="status">{said || caption}</p>
        <div class="buttons">
          {@render buttons?.()}
          {#if notes}
            <Button type="button" variant="secondary" bind:ref={noteButton} onclick={startNoting}>Note</Button>
          {/if}
          {#if at}
            <Button
              icon
              type="button"
              variant="secondary"
              bind:ref={fillButton}
              aria-label={full.open ? "Leave the full screen" : "Fill the screen"}
              onclick={() => (full.open ? full.close() : fill())}
              ><Glyph
                d={full.open
                  ? "M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5"
                  : "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"}
              /></Button
            >
          {/if}
        </div>
      </div>
    {/if}
  </dialog>
</div>

<style>
  /* In the reply the dialog is a plain block. */
  .embed-stage {
    position: static;
    box-sizing: border-box;
    width: 100%;
    max-width: none;
    margin: 0;
    padding: 0;
    border: 0;
    background: var(--canvas);
    color: inherit;
  }
  .embed-stage:focus {
    outline: none;
  }
  .embed-stage.is-full {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    height: 100dvh;
    max-height: none;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
    overscroll-behavior: contain;
  }
  .media {
    position: relative;
  }
  .is-full > .media {
    flex: 1;
    min-height: 0;
  }
  /* What stands in it is as large as the screen leaves it. */
  .is-full > .media > :global(:first-child) {
    width: 100%;
    height: 100%;
    max-height: none;
  }
  .marks {
    position: absolute;
    inset: 0;
    cursor: crosshair;
    touch-action: none;
  }
  /* White with a dark edge: it shows on every picture. */
  .spot {
    position: absolute;
    box-sizing: border-box;
    width: 20px;
    height: 20px;
    border: 2px solid white;
    border-radius: 50%;
    box-shadow:
      0 0 0 1px black,
      inset 0 0 0 1px black;
    translate: -50% -50%;
    pointer-events: none;
  }
  .spot.is-area {
    border-radius: 0;
    translate: none;
  }
  .bar,
  .remark {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
  }
  .embed-caption {
    flex: 1 1 140px;
    min-width: 0;
    margin: 0;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .buttons {
    display: flex;
    gap: var(--space-2);
    margin-inline-start: auto;
  }
  .hint {
    flex: 1 0 100%;
    margin: 0;
    color: var(--muted);
  }
  /* 16px, so a phone never zooms in on focus. */
  .field {
    flex: 1 1 120px;
    box-sizing: border-box;
    min-width: 0;
    height: 44px;
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--border-control);
    background: var(--surface);
    color: var(--text);
    font: 16px / 1.5 var(--sans);
  }
  .field:focus {
    border-color: var(--focus);
    outline: none;
  }
</style>
