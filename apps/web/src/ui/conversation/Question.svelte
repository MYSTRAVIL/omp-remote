<script lang="ts">
  // One question of an ask: its options on a Hardpoint RadioGroup (one answer)
  // or CheckboxGroup (several), and a TextArea for an answer of one's own
  // unless the host takes only its options (`optionsOnly`). Option values are
  // their indexes, so any label the host sends (empty, repeated, with ", ")
  // goes back exactly as sent. A lone single-answer question (`ontap`) shows
  // its options as buttons that send on a tap; the TextArea and Send still
  // take an answer of one's own. The text around the question (`context`: a
  // form's, or the plan omp puts up for review) shows above it, as Markdown
  // when the host says it is. `stepped`: the ask shows one question at a
  // time, so the stepper above says its place.
  import { CheckboxGroup, RadioGroup, Tag, TextArea } from "@mystravil/hardpoint";
  import type { InteractionQuestion } from "@omp-remote/protocol";
  import { untrack } from "svelte";
  import type { AskAnswer } from "../../core/ask-drafts";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Markdown from "./Markdown.svelte";
  import { questionAnswer } from "./interaction-view";

  interface Props {
    question: InteractionQuestion;
    /** Its zero-based place in the ask, and how many the ask has; the
     *  number ("2 / 3") shows only when there are several, not `stepped`. */
    index: number;
    count: number;
    /** While the answer is on its way. */
    disabled: boolean;
    /** A tap on an option sends it (`tapQuestion`); absent, a pick waits for Send. */
    ontap?: (option: number) => void;
    /** The ask shows one question at a time: no number, no rule above it. */
    stepped?: boolean;
    /** Another question of the ask shows: this one waits out of sight. */
    hidden?: boolean;
    /** The answer as it was left (`AskDrafts`). Read once. */
    saved?: AskAnswer | undefined;
    /** The user changed the answer: `draft` says it as it is now. */
    onedit(): void;
    /** Gives the open viewer of a picture in `context` its history entry. */
    onOverlay: OverlayOpener;
  }

  let {
    question,
    index,
    count,
    disabled,
    ontap,
    stepped = false,
    hidden = false,
    saved,
    onedit,
    onOverlay,
  }: Props = $props();
  const uid = $props.id();
  const legendId = `${uid}-legend`;
  const hintId = `${uid}-hint`;

  const items = $derived(
    (question.options ?? []).map((option, at) => ({
      value: String(at),
      label: option.label,
      hint: option.description,
      tag: question.recommended === at ? "Recommended" : undefined,
    })),
  );
  /** A box for an answer of one's own: always for a question without
   *  options, never for one whose host takes only its options. */
  const ownAnswer = $derived(items.length === 0 || question.optionsOnly !== true);
  const hint = $derived(
    ontap
      ? ownAnswer
        ? "Choose an option to send it, or write your own answer."
        : "Choose an option to send it."
      : question.multi
        ? ownAnswer
          ? "Choose all that apply. You can add your own answer."
          : "Choose all that apply."
        : ownAnswer
          ? "Choose one option or write your own answer."
          : "Choose one option.",
  );

  /** The options picked when it was left, if it was. */
  const left = untrack(() => saved?.picks.filter((pick) => question.options?.[Number(pick)] !== undefined));
  /** The picked option of a single-answer question; '' for none. */
  let single = $state(untrack(() => (question.multi ? "" : (left?.[0] ?? ""))));
  /** The picked options of a multi-select. They start as the host picked
   *  them; the user's picks then own them. */
  let several = $state<string[]>(untrack(() => left ?? (question.checked ?? []).map(String)));
  /** The answer box's text. */
  let own = $state(untrack(() => saved?.text ?? ""));
  let error = $state<string | undefined>(undefined);
  let group = $state<HTMLElement | null>(null);
  let box = $state<HTMLTextAreaElement | null>(null);

  /** Typing replaces a single pick: the text is the answer until a pick. */
  function typed(): void {
    error = undefined;
    if (!question.multi) single = "";
    onedit();
  }

  /** The answer as it is now, to be left for later. */
  export function draft(): AskAnswer {
    return { picks: question.multi ? [...several] : single === "" ? [] : [single], text: own };
  }

  export function answer(): string | undefined {
    const picked = question.multi ? several : single === "" ? [] : [single];
    const result = questionAnswer(question, picked.map(Number), box?.value ?? "");
    if (result !== undefined) return result;
    if (items.length === 0) error = `Write an answer before ${stepped ? "going on" : "sending"}.`;
    focus();
    return undefined;
  }

  /** Focus its first control: the options' tab stop (the first option that
   *  can be chosen), else the answer box. */
  export function focus(): void {
    if (items.length > 0)
      group?.querySelector<HTMLElement>('[role="radio"][tabindex="0"], [role="checkbox"], .question-option')?.focus();
    else box?.focus();
  }
</script>

{#snippet legend()}
  <span class="question-title" id={legendId}>
    {#if count > 1 && !stepped}<span class="question-number hp-label">{index + 1} / {count}</span>{/if}
    <span class="question-text">{question.question}</span>
  </span>
{/snippet}

<div class="question" class:later={index > 0 && !stepped} {hidden}>
  {#if question.context && question.contextFormat === "markdown"}
    <div class="hp-prose"><Markdown text={question.context} {onOverlay} /></div>
  {:else if question.context}
    <p class="question-context">{question.context}</p>
  {/if}
  {#if items.length === 0}
    <p class="question-legend">{@render legend()}</p>
  {:else if ontap}
    {@const tap = ontap}
    <div class="question-choices" role="group" aria-labelledby={legendId} aria-describedby={hintId} bind:this={group}>
      <p class="question-legend">{@render legend()}</p>
      <p class="question-hint hp-caption" id={hintId}>{hint}</p>
      {#each items as item, at (at)}
        <button
          type="button"
          class="question-option"
          aria-labelledby="{uid}-option-{at}"
          aria-describedby={item.hint ? `${uid}-option-${at}-hint` : undefined}
          {disabled}
          onclick={() => tap(at)}
        >
          <span id="{uid}-option-{at}"
            >{item.label}{#if item.tag}{" "}<Tag as="span">{item.tag}</Tag>{/if}</span
          >
          {#if item.hint}
            <span class="question-option-hint hp-caption" id="{uid}-option-{at}-hint">{item.hint}</span>
          {/if}
        </button>
      {/each}
    </div>
  {:else if question.multi}
    <CheckboxGroup {legend} {hint} {items} {disabled} bind:value={several} onValueChange={onedit} bind:ref={group} />
  {:else}
    <RadioGroup {legend} {hint} {items} {disabled} bind:value={single} onValueChange={onedit} bind:ref={group} />
  {/if}
  {#if ownAnswer}
    <TextArea
      label="Your answer"
      class="question-input"
      placeholder="Write your answer…"
      autocomplete="off"
      rows={3}
      required={items.length === 0}
      aria-describedby={legendId}
      {error}
      {disabled}
      bind:value={own}
      oninput={typed}
      bind:ref={box}
    />
  {/if}
</div>

<style>
  .question {
    display: grid;
    gap: var(--space-5);
    min-width: 0;
  }
  /* A rule between one question and the next. */
  .later {
    padding-top: var(--space-6);
    border-top: 1px solid var(--border);
  }
  /* The question as a free-text answer's name: the groups' legend type. */
  .question-legend {
    margin: 0;
    font-size: var(--type-body);
    font-weight: 500;
    line-height: 24px;
  }
  .question-title {
    display: block;
    overflow-wrap: anywhere;
  }
  /* The form text the host wrote around the question, as written. */
  .question-context {
    margin: 0;
    font-size: var(--type-body);
    line-height: 24px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .question-number {
    display: block;
    margin-bottom: var(--space-1);
    color: var(--muted);
  }
  /* A one-tap question: the legend, its hint, then a button per option,
     8px apart, as a RadioGroup lays out its rows. */
  .question-choices {
    display: grid;
    gap: var(--space-2);
    min-width: 0;
  }
  .question-hint {
    margin: 0 0 var(--space-1);
    color: var(--muted);
  }
  /* An option is a full-width outlined row with the host's label as written
     (never caps) and its description under it. */
  .question-option {
    display: grid;
    gap: var(--space-1);
    box-sizing: border-box;
    width: 100%;
    min-height: var(--control-height);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border-control);
    background: var(--canvas);
    color: var(--text);
    font: inherit;
    font-size: var(--type-body);
    line-height: 24px;
    text-align: start;
    overflow-wrap: anywhere;
    cursor: pointer;
  }
  .question-option:active:not(:disabled) {
    background: var(--surface-raised);
  }
  .question-option:disabled {
    border-color: var(--border);
    color: var(--muted);
    cursor: not-allowed;
  }
  @media (hover: hover) and (pointer: fine) {
    .question-option:hover:not(:disabled, :active) {
      background: var(--surface-hover);
    }
  }
  .question-option-hint {
    color: var(--muted);
  }
</style>
