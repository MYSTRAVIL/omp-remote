<script lang="ts">
  // An open session's header; the contract is in session-header.ts.
  import { Button, Dialog, Menu, MenuItem, TextField } from "@mystravil/hardpoint";
  import { flushSync, untrack } from "svelte";
  import type { Attachment } from "svelte/attachments";
  import { MediaQuery } from "svelte/reactivity";
  import { SESSION_NAME_MAX } from "../../core/session-prefs";
  import { CHANGE_EXPIRES_MS } from "../conversation/pending-changes";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import ConnectionStatus from "./ConnectionStatus.svelte";
  import ProjectIcon from "./ProjectIcon.svelte";
  import type { SessionHeaderProps } from "./session-header";

  let {
    titleId,
    ownTitle,
    location,
    projectIcon,
    cache,
    pref,
    pending,
    connection,
    schedule,
    now,
    searchId,
    searchOpen,
    hostRename = false,
    renaming,
    onBack,
    onSearch,
    onAttention,
    onRetryConnection,
    onPin,
    onRename,
    onTree,
    onEnd,
    onOverlay,
  }: SessionHeaderProps = $props();
  const uid = $props.id();

  const title = $derived(pref?.name || ownTitle || "Untitled session");
  const pinned = $derived(pref?.pinned === true);
  // Nothing to offer where nothing keeps a pin or a name and nothing can end
  // (the dev previews, an ended session): then there is no ⋯ at all.
  const offered = $derived(
    onPin !== undefined || onRename !== undefined || onTree !== undefined || onEnd !== undefined,
  );

  /** Bumped when a host rename passes its time unanswered, so it stops showing. */
  let renameExpired = $state(0);
  /** The host rename still shown waiting; one past its time no longer is. */
  const renameWaiting = $derived.by(() => {
    void renameExpired;
    return renaming !== undefined && Date.now() - renaming.at < CHANGE_EXPIRES_MS ? renaming : undefined;
  });
  $effect(() => {
    const at = renaming?.at;
    if (at === undefined) return;
    const left = at + CHANGE_EXPIRES_MS - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => {
      renameExpired += 1;
    }, left);
    return () => clearTimeout(timer);
  });
  /** The line above the title: where the session runs, or the rename on its way. */
  const locationText = $derived(renameWaiting ? `Renaming to “${renameWaiting.name}”…` : location);

  // Each holds its open history entry, so Android back closes it.
  const menu = new DialogState((close) => onOverlay(close));
  const rename = new DialogState((close) => onOverlay(close));
  /** The name field's text while the dialog is open. */
  let name = $state("");

  let more = $state<HTMLElement | null>(null);
  let field = $state<HTMLInputElement | null>(null);
  let heading = $state<HTMLElement | null>(null);
  let searchToggle = $state<HTMLElement | null>(null);
  /** The menu closed on a press outside it: focus stays where the press put it. */
  let pressedOutside = false;
  /** `close()` closed it: focus stays where it is. */
  let quiet = false;

  // What is no longer offered closes.
  $effect(() => {
    const keepMenu = offered;
    const keepRename = onRename !== undefined;
    untrack(() => {
      if (!keepMenu) menu.close();
      if (!keepRename) rename.close();
    });
  });

  export function focusTitle(): void {
    heading?.focus({ preventScroll: true });
  }

  export function focusSearch(): void {
    searchToggle?.focus({ preventScroll: true });
  }

  export function close(): void {
    if (menu.open || rename.open) quiet = true;
    menu.close();
    rename.close();
  }

  /** Back to ⋯ as the menu or the dialog closes, unless a press outside or `close()` closed it. */
  function returnFocus(event: Event): void {
    const outside = pressedOutside;
    pressedOutside = false;
    if (outside) return;
    event.preventDefault();
    if (quiet) quiet = false;
    else more?.focus({ preventScroll: true });
  }

  /**
   * Close the menu, and let it hand focus back to ⋯ at once, before `run`
   * opens a dialog: that dialog then returns focus to ⋯ as it closes.
   */
  function afterMenu(run: () => void): void {
    menu.close();
    flushSync();
    run();
  }

  /** Open Rename… (also the command list's `/rename` with no name). */
  export function openRename(): void {
    afterMenu(() => {
      // A host name starts from the title the session has; this device's
      // own name starts from itself.
      name = hostRename ? pref?.name || ownTitle : (pref?.name ?? "");
      rename.show();
    });
  }

  /** Save `value` (blank: the session's own title again) and close the
   *  dialog. A host name cannot be blank. */
  function save(value: string): void {
    const trimmed = value.trim();
    if (hostRename && trimmed === "") return;
    rename.close();
    onRename?.(trimmed);
  }

  // A header line whose text overflows scrolls to its end and back once,
  // as the session opens, its text changes or the line is tapped, then rests
  // on its ellipsis. Reduced motion keeps the ellipsis.
  const reduceMotion = new MediaQuery("prefers-reduced-motion: reduce");
  let locationLine = $state<HTMLElement | null>(null);
  let titleOverflow = $state(0);
  let locationOverflow = $state(0);
  let titlePlaying = $state(false);
  let locationPlaying = $state(false);
  let resized = $state(0);
  /** The texts each line last played for. */
  let titlePlayed: string | undefined;
  let locationPlayed: string | undefined;

  const observeSize: Attachment<HTMLElement> = (node) => {
    const observer = new ResizeObserver(() => {
      resized += 1;
    });
    observer.observe(node);
    return () => observer.disconnect();
  };

  /** How far `line`'s text overflows it, in px; 0 under reduced motion. */
  function overflow(line: HTMLElement | null): number {
    const inner = line?.firstElementChild;
    if (!line || !(inner instanceof HTMLElement) || reduceMotion.current) return 0;
    return inner.scrollWidth - line.clientWidth;
  }

  // Effects run once the DOM shows the new text.
  $effect(() => {
    void resized;
    const titleText = title;
    const locationNow = locationText;
    titleOverflow = overflow(heading);
    locationOverflow = overflow(locationLine);
    untrack(() => {
      if (titleText !== titlePlayed) {
        titlePlayed = titleText;
        titlePlaying = titleOverflow > 4;
      }
      if (locationNow !== locationPlayed) {
        locationPlayed = locationNow;
        locationPlaying = locationOverflow > 4;
      }
    });
  });
</script>

{#snippet glyph(path: string)}
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"><path d={path} /></svg
  >
{/snippet}

{#snippet line(overflowPx: number, text: string, playing: boolean, ended: () => void)}
  {@const scrolling = playing && overflowPx > 4}
  <span
    class={["inner", scrolling && "is-scrolling"]}
    style:--marquee-shift={scrolling ? `${-overflowPx}px` : undefined}
    style:--marquee-duration={scrolling ? `${Math.max(6, Math.round(overflowPx / 35) + 4) * 2}s` : undefined}
    onanimationend={ended}>{text}</span
  >
{/snippet}

<header class="session-header" {@attach observeSize}>
  <Button icon variant="tertiary" class="back" aria-label="Sessions" onclick={onBack}>
    {@render glyph("m14 5-7 7 7 7")}
  </Button>
  <div class={["heading", pending > 0 && "has-pending"]}>
    <div class="meta">
      {#if connection}
        <div class="link">
          <ConnectionStatus status={connection} onRetry={onRetryConnection} dotOnly {schedule} {now} />
        </div>
      {/if}
      {#if projectIcon}
        <span class="project-mark"><ProjectIcon icon={projectIcon} /></span>
      {/if}
      <!-- Tapping a cut line plays it again. -->
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <p
        class={["location hp-mono", renameWaiting && "is-renaming"]}
        aria-busy={renameWaiting ? "true" : undefined}
        bind:this={locationLine}
        onclick={() => (locationPlaying = locationOverflow > 4)}
      >
        {@render line(locationOverflow, locationText, locationPlaying, () => (locationPlaying = false))}
      </p>
      {#if cache}
        <span class={["cache", cache.soon && "is-soon"]} title="How long the next message still reads this conversation from the prompt cache."
          >{cache.text}</span
        >
      {/if}
      <!-- On a phone, requests waiting take the location's line, so the header keeps its height. -->
      {#if pending > 0}
        <button type="button" class="attention-line" onclick={onAttention}>{pending} to answer</button>
      {/if}
    </div>
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
    <h1
      id={titleId}
      class="title hp-page-title"
      tabindex="-1"
      bind:this={heading}
      onclick={() => (titlePlaying = titleOverflow > 4)}
    >
      {@render line(titleOverflow, title, titlePlaying, () => (titlePlaying = false))}
    </h1>
  </div>
  {#if pending > 0}
    <Button class="attention" onclick={onAttention}>{pending} to answer</Button>
  {/if}
  <Button
    icon
    variant="tertiary"
    aria-label="Search this conversation"
    title="Search this conversation"
    aria-expanded={searchOpen}
    aria-controls={searchId}
    bind:ref={searchToggle}
    onclick={onSearch}
  >
    {@render glyph("M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13m4.6-1.9L20 20")}
  </Button>
  {#if offered}
    <Menu
      bind:open={menu.open}
      label="Session options"
      align="end"
      onInteractOutside={() => (pressedOutside = true)}
      onCloseAutoFocus={returnFocus}
    >
      {#snippet trigger({ props })}
        <Button {...props} icon variant="tertiary" aria-label="Session options" title="Session options" bind:ref={more}>
          {@render glyph(
            "M5 11a1 1 0 1 1 0 2 1 1 0 0 1 0-2m7 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2m7 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2",
          )}
        </Button>
      {/snippet}
      {#if onPin}
        <MenuItem onSelect={() => onPin?.(!pinned)}>{pinned ? "Unpin" : "Pin to top"}</MenuItem>
      {/if}
      {#if onRename}
        <MenuItem onSelect={openRename}>Rename…</MenuItem>
      {/if}
      {#if onTree}
        <MenuItem onSelect={() => afterMenu(() => onTree?.())}>Session tree</MenuItem>
      {/if}
      {#if onEnd}
        <MenuItem tone="danger" title="End this session" onSelect={() => afterMenu(() => onEnd?.())}>End session</MenuItem>
      {/if}
    </Menu>
  {/if}
</header>

<Dialog
  bind:open={rename.open}
  title="Rename this session"
  description={hostRename ? "The name shows on its machine too, and in omp's list of sessions to resume." : undefined}
  onOpenAutoFocus={(event: Event) => {
    event.preventDefault();
    field?.focus();
    field?.select();
  }}
  onCloseAutoFocus={returnFocus}
>
  <form
    id="{uid}-rename"
    onsubmit={(event) => {
      event.preventDefault();
      save(name);
    }}
  >
    <TextField
      label={hostRename ? "Session name" : "Session name on this device"}
      bind:value={name}
      bind:ref={field}
      placeholder={ownTitle || "Untitled session"}
      maxlength={SESSION_NAME_MAX}
      required={hostRename}
      autocomplete="off"
      enterkeyhint="done"
    />
  </form>
  {#snippet actions({ close: cancel })}
    {#if !hostRename && pref?.name}
      <Button variant="tertiary" type="button" onclick={() => save("")}>Use session title</Button>
    {/if}
    <Button variant="secondary" type="button" onclick={cancel}>Cancel</Button>
    <Button variant="primary" type="submit" form="{uid}-rename" disabled={hostRename && name.trim() === ""}>Save</Button>
  {/snippet}
</Dialog>

<style>
  /* The header bar itself (height, side insets, border) is styles/app.css
     `.session-header`, which a subagent's view shares. */
  .heading {
    flex: 1;
    min-width: 0;
  }
  .location {
    margin: 0;
    color: var(--muted);
    font-size: var(--type-label);
    line-height: 1.5;
  }
  /* A host rename on its way: the line says so until the title changes. */
  .location.is-renaming {
    color: var(--text);
    cursor: progress;
  }
  /* Each line fits with an ellipsis; one whose text overflows scrolls to its
     end and back once (as it opens, changes or is tapped), then rests on the
     ellipsis. Reduced motion keeps the ellipsis. */
  .location,
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    margin: 0;
  }
  .inner {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
    vertical-align: bottom;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .inner.is-scrolling {
    max-width: none;
    overflow: visible;
    text-overflow: clip;
    animation: marquee var(--marquee-duration, 18s) var(--settle) 1;
  }
  @keyframes marquee {
    0%,
    10% {
      transform: translateX(0);
    }
    45%,
    55% {
      transform: translateX(var(--marquee-shift, 0));
    }
    90%,
    100% {
      transform: translateX(0);
    }
  }
  /* Below 600px only: see the phone rules. */
  .attention-line {
    display: none;
  }
  /* A warning edge: requests wait for an answer. */
  .session-header :global(.attention) {
    flex: none;
    box-shadow: inset 3px 0 0 var(--warn);
  }
  /* The location's line, the link's dot leading it. The dot's 44px target
     reaches over the space above and below and stops at the back button, so
     the line keeps its text height. */
  .meta {
    display: flex;
    align-items: center;
    min-width: 0;
    margin: 0 0 var(--space-1);
  }
  .meta .location {
    flex: 1;
    min-width: 0;
  }
  /* The prompt cache ends the line; a long location gives way to it. */
  .cache {
    flex: none;
    margin-left: var(--space-3);
    color: var(--muted);
    font: var(--type-label) / 1.5 var(--sans);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .cache.is-soon {
    color: var(--warn);
  }
  /* The project's icon leads the location's line, sized by its text. */
  .project-mark {
    display: flex;
    flex: none;
    margin-right: 6px;
    font-size: var(--type-label);
  }
  .link {
    position: relative;
    z-index: 1;
    display: flex;
    flex: none;
    margin-block: calc((18px - var(--control-height)) / 2);
    margin-inline: calc(-1 * var(--space-1)) calc((var(--control-height) - 8px) / -2 + 6px);
  }

  /* Phones: back, title, search, options and the link's dot on one row (at
     360px, beside four 44px controls), the title keeping at least 40% of the
     width. "N to answer" takes the location's line above the title, so
     requests coming and going never change the header's height. */
  @media (max-width: 599px) {
    .heading {
      flex: 1 1 40%;
      min-width: 40%;
    }
    .session-header :global(.attention),
    .heading.has-pending .location,
    .heading.has-pending .cache,
    .heading.has-pending .project-mark {
      display: none;
    }
    /* The location's line, with a warning edge; its touch target reaches
       44px over the space above and below it. */
    .attention-line {
      position: relative;
      display: block;
      max-width: 100%;
      margin: 0;
      padding: 0 var(--space-2);
      border: 0;
      background: transparent;
      box-shadow: inset 3px 0 0 var(--warn);
      color: var(--text);
      font: var(--type-label) / 1.5 var(--sans);
      font-weight: 600;
      text-align: left;
      white-space: nowrap;
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
    }
    .attention-line::before {
      content: "";
      position: absolute;
      inset: -13px -4px;
    }
    .attention-line:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }
  }
  /* The rail beside the session has the sessions and the link's dot. */
  @media (min-width: 900px) {
    .meta {
      margin-bottom: 6px;
    }
    .session-header :global(.back),
    .link {
      display: none;
    }
  }
</style>
