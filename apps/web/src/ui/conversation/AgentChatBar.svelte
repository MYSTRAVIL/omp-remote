<script lang="ts">
  // The message bar under a subagent's transcript (AgentView.svelte), where
  // the session's composer sits under its feed, drawn as that composer is.
  // What it sends steers into the subagent's turn, or wakes it (omp's
  // Collab room revives a parked subagent first). Enter types a new line;
  // Ctrl or Cmd+Enter sends, as in the composer. The input grows with its
  // text up to the composer's cap, then scrolls. Its text lives in the
  // element, never drawn from state, so nothing redrawn around it moves the
  // caret or focus.
  import { Button } from "@mystravil/hardpoint";
  import { notSent } from "./composer";

  interface Props {
    sessionId: string;
    agentId: string;
    /** The subagent's name, as its view's title has it. */
    name: string;
    /** Why the last message did not reach the subagent (`AgentChat.error`). */
    error: string | undefined;
    ended: boolean;
    unreachable: boolean;
    /** Why nothing can be sent now though the session runs: its machine is
     *  offline (the composer's `refusal`). */
    refusal: string | undefined;
    /** The subagent's first rows are still on their way: a message sent now
     *  could not tell its own row from an earlier one with the same words,
     *  so Send waits for them (a failed fetch lets it go). */
    loading: boolean;
    /** True once the phone took the message (sent, or held for the link). */
    onSend(sessionId: string, agentId: string, text: string): Promise<boolean>;
  }

  let { sessionId, agentId, name, error, ended, unreachable, refusal, loading, onSend }: Props = $props();
  const uid = $props.id();
  const reasonId = `${uid}-reason`;

  let form = $state<HTMLFormElement>();
  let input = $state<HTMLTextAreaElement>();
  /** The input's box: it holds its height while the input is measured. */
  let inputWrap = $state<HTMLDivElement>();

  /** The input's text as of its last change, for Send; the element holds the truth. */
  let text = $state("");
  /** Bumped by every change to the input's text: a send clears only the text it sent. */
  let revision = 0;
  let sending = $state(false);
  /** A word about the last send; "" says nothing. */
  let status = $state("");

  const locked = $derived(ended || unreachable);
  /** A locked session says so on its own; reconnecting would not change that. */
  const refused = $derived(locked ? undefined : refusal);
  /** The composer's words for these states, less its saved-draft clause: this bar keeps no draft. */
  const lockedNotice = $derived(
    unreachable
      ? "Not reachable. Restart this omp session to reconnect."
      : ended
        ? "This session has ended."
        : undefined,
  );
  const blocked = $derived(locked || sending || loading || refused !== undefined);
  const hasText = $derived(text.trim() !== "");

  function typed(): void {
    if (!input) return;
    revision += 1;
    text = input.value;
    // A word about the last send is not about what is typed now.
    if (!sending) status = "";
    fit();
  }

  /** Enter types a new line; Ctrl or Cmd+Enter sends (the composer's `inputKeydown`). */
  function keydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void send();
    }
  }

  async function send(): Promise<void> {
    if (!input || blocked) return;
    const raw = input.value;
    const trimmed = raw.trim();
    if (trimmed === "") return;
    const sentRevision = revision;
    sending = true;
    status = "Sending…";
    const sent = await onSend(sessionId, agentId, trimmed).catch(() => false);
    sending = false;
    if (!sent) {
      status = notSent("Message", "Your draft is still here.");
      return;
    }
    status = "";
    if (!input) return;
    // Text typed while it went is a new draft, and stays.
    if (sentRevision === revision && input.value === raw) {
      input.value = "";
      text = "";
      revision += 1;
      fit();
    }
    // Focus stays in the bar: Send, disabled while it went, may have lost it.
    const focused = document.activeElement;
    if (focused === null || focused === document.body || form?.contains(focused))
      input.focus({ preventScroll: true });
  }

  // ---- The input grows with its text ----------------------------------------

  /** Size the input to its text, between its CSS min-height and max-height. */
  function fit(): void {
    if (!input || !inputWrap) return;
    const scrollTop = input.scrollTop;
    const style = getComputedStyle(input);
    const borders = Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth);
    // Measuring drops the input to one row for a moment; its box keeps its
    // height meanwhile, so the feed above never grows and clamps a reader.
    inputWrap.style.minHeight = `${inputWrap.getBoundingClientRect().height}px`;
    input.style.overflowY = "hidden";
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight + borders}px`;
    input.style.overflowY = "";
    inputWrap.style.minHeight = "";
    input.scrollTop = scrollTop;
  }

  /** A new width wraps the text anew (rotation, the rail, a resized window). */
  function watchWidth(node: HTMLTextAreaElement): () => void {
    let width = 0;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const next = entry.borderBoxSize[0]?.inlineSize ?? entry.contentRect.width;
      if (next <= 0 || next === width) return;
      width = next;
      fit();
    });
    observer.observe(node, { box: "border-box" });
    return () => observer.disconnect();
  }
</script>

<form bind:this={form} class="session-bottom agent-chat" aria-label="Message to {name}" onsubmit={(event) => event.preventDefault()}>
  {#if error}
    <p class="agent-chat-error" role="alert">{error}</p>
  {/if}
  <p class="notice" id={refused === undefined ? undefined : reasonId} role="status">{refused ?? ""}</p>
  <div class="row">
    <div class="input-wrap" bind:this={inputWrap}>
      <textarea
        bind:this={input}
        class="input"
        rows="1"
        placeholder="Message {name}"
        aria-label="Message {name}"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        aria-describedby={lockedNotice !== undefined || refused !== undefined ? reasonId : undefined}
        autocomplete="off"
        disabled={locked}
        oninput={typed}
        onkeydown={keydown}
        {@attach watchWidth}
      ></textarea>
    </div>
    <Button
      variant="primary"
      type="button"
      class="send"
      disabled={blocked || !hasText}
      title={refused ?? lockedNotice ?? (loading ? "The transcript is still loading." : "Send your message.")}
      aria-busy={sending ? "true" : "false"}
      onclick={() => void send()}>{sending ? "Sending…" : "Send"}</Button
    >
  </div>
  {#if lockedNotice !== undefined}
    <p class="ended" id={reasonId}>{lockedNotice}</p>
  {/if}
  <p class="status" role="status">{status}</p>
</form>

<style>
  /* The session composer's box (Composer.svelte): its insets, its one gap
     between rows, and `.session-bottom` (styles/app.css) for the surface,
     the top border, the bottom safe area and the notice dock's anchor. */
  .agent-chat {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-2) calc(var(--space-3) + env(safe-area-inset-right))
      calc(var(--space-2) + env(safe-area-inset-bottom)) calc(var(--space-3) + env(safe-area-inset-left));
  }
  @media (min-width: 900px) {
    .agent-chat {
      padding: var(--space-3) var(--session-bar-right) calc(var(--space-2) + env(safe-area-inset-bottom))
        var(--session-bar-left);
    }
  }
  /* Its lines fill the pane, as the composer's do. */
  .agent-chat > p {
    --measure: none;
  }

  /* The input, then Send at its end, level with its last line. */
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: end;
    gap: var(--space-2);
  }
  .row :global(.send) {
    min-width: 76px;
    justify-content: center;
  }

  /* The composer's input: 16px at every width, so a phone never zooms in on
     focus, and the same cap on its growth. */
  .input {
    display: block;
    box-sizing: border-box;
    width: 100%;
    height: 44px;
    min-height: 44px;
    max-height: min(164px, 25dvh);
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--border-control);
    background: var(--surface);
    color: var(--text);
    font: 16px / 1.5 var(--sans);
    resize: none;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--canvas);
  }
  .input::placeholder {
    color: var(--muted);
    opacity: 1;
  }
  .input:focus {
    border-color: var(--focus);
    outline: none;
  }
  .input:disabled {
    border-color: var(--border);
    color: var(--muted);
    cursor: not-allowed;
  }

  /* Why the last message did not reach the subagent: the view's own error
     line (AgentView.svelte `.agent-error`). */
  .agent-chat-error {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border-left: 2px solid var(--danger);
    background: var(--surface-hover);
    color: var(--text);
    font-size: var(--type-caption);
    overflow-wrap: anywhere;
  }

  /* The machine offline, as the composer says it. */
  .notice {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--warn);
    background: var(--surface-hover);
    color: var(--text);
    font-size: var(--type-caption);
  }
  .notice:empty {
    display: none;
  }
  .ended {
    margin: 0;
    color: var(--muted);
    font-size: var(--type-caption);
  }
  /* One line about the last send, as the composer's. */
  .status {
    position: relative;
    margin: 0;
    padding: var(--space-2) var(--space-3) var(--space-2) 36px;
    border-left: 2px solid var(--text);
    background: var(--surface-hover);
    color: var(--text);
    font-size: var(--type-caption);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .status::before {
    content: "";
    position: absolute;
    top: 11px;
    left: 11px;
    width: 15px;
    height: 15px;
    background: var(--status-mark) center / contain no-repeat;
  }
  .status:empty {
    display: none;
  }
  @media (forced-colors: active) {
    .status::before {
      background-image: none;
      border: 1px solid CanvasText;
    }
  }
</style>
