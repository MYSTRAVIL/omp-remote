<script lang="ts">
  // Find in this conversation: one row under the header, hidden until opened.
  // The query field, "3 of 12" (or "No matches", or nothing while a search is
  // due), Older match, Newer match and Close. Enter steps to the older match,
  // Shift+Enter to the newer one; Escape closes from anywhere in the bar.
  // Opening it, the row takes its place at once and its content fades in, as
  // Hardpoint's Disclosure does; closing cuts. A view drawn with it open does
  // not fade.
  import { Button, TextField } from "@mystravil/hardpoint";
  import { enter } from "@mystravil/hardpoint/motion";
  import { untrack } from "svelte";
  import Glyph from "../shell/Glyph.svelte";

  interface Props {
    /** The bar's id: the header's toggle names it (`aria-controls`). */
    id: string;
    open: boolean;
    /** The query as typed; bindable. */
    query: string;
    /** The current match's index (-1 for none) and how many there are;
     *  undefined while a search is due (typed, not yet run): no count shows
     *  and the steps are off until it runs. */
    count: { current: number; count: number } | undefined;
    /** The query changed. */
    oninput(): void;
    /** Older (-1) or newer (1) match. */
    onstep(step: 1 | -1): void;
    onclose(): void;
  }

  let { id, open, query = $bindable(""), count, oninput, onstep, onclose }: Props = $props();

  let input = $state<HTMLInputElement | null>(null);
  let row = $state<HTMLDivElement>();
  const blank = $derived(query.trim() === "");
  /** Matches to step through: off while a search is due, or none found. */
  const steps = $derived(count !== undefined && count.count > 0);

  // Runs after the row shows: the effect follows the DOM update.
  let wasOpen = untrack(() => open);
  $effect(() => {
    const opened = open && !wasOpen;
    wasOpen = open;
    if (opened && row) enter(row, "expand");
  });

  export function focus(): void {
    input?.focus({ preventScroll: true });
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  bind:this={row}
  {id}
  class="session-search"
  role="search"
  hidden={!open}
  onkeydown={(event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    onclose();
  }}
>
  <!-- The query reaches the owner through the binding, not an oninput
       attribute: Svelte delegates those, and a delegated handler hears only
       bubbling events. Hardpoint's search well hides the browser's own clear
       button and draws its Clear, which updates the binding too. -->
  <div class="session-search-field">
    <TextField
      bind:ref={input}
      bind:value={
        () => query,
        (value) => {
          query = value;
          oninput();
        }
      }
      class="session-search-input"
      type="search"
      label="Search this conversation"
      labelHidden
      clearLabel="Clear search"
      enterkeyhint="search"
      autocomplete="off"
      spellcheck={false}
      placeholder="Search this conversation"
      onkeydown={(event: KeyboardEvent) => {
        if (event.key !== "Enter" || event.isComposing) return;
        event.preventDefault();
        onstep(event.shiftKey ? 1 : -1);
      }}
    />
  </div>
  <span class="session-search-count" role="status" aria-live="polite"
    >{blank || count === undefined ? "" : count.count === 0 ? "No matches" : `${count.current + 1} of ${count.count}`}</span
  >
  <Button variant="tertiary" icon type="button" aria-label="Older match" disabled={!steps} onclick={() => onstep(-1)}
    ><Glyph d="m6 15 6-6 6 6" /></Button
  >
  <Button variant="tertiary" icon type="button" aria-label="Newer match" disabled={!steps} onclick={() => onstep(1)}
    ><Glyph d="m6 9 6 6 6-6" /></Button
  >
  <Button variant="tertiary" icon type="button" aria-label="Close search" onclick={onclose}
    ><Glyph d="m6 6 12 12M6 18 18 6" /></Button
  >
</div>
