<script lang="ts" module>
  import { type FieldValue, type FormField, type SwipeCard, initialValue } from "@omp-remote/protocol/ask-form";
  import type { AskAnswer, AskAnswers } from "../../core/ask-drafts";

  /** One field's answer while it is edited. */
  class FieldEntry {
    readonly field: FormField;
    /** Its index in the form's fields. */
    readonly index: number;
    /** A choice's picked options: indexes into its options, as strings, as
     *  the groups hold their values. */
    picks = $state<string[]>([]);
    /** A choice's own answer (omp's Other), or a text field's text. */
    text = $state("");
    /** What is wrong with the answer, shown under the field once Send finds it. */
    error = $state<string | undefined>(undefined);

    constructor(field: FormField, index: number) {
      this.field = field;
      this.index = index;
      const value = initialValue(field);
      if (value.kind === "choice") this.picks = [...value.picks].map(String);
      else this.text = value.value;
    }

    /** A password is never kept on the device. */
    get secret(): boolean {
      return this.field.kind === "text" && this.field.type === "password";
    }

    /** Put back the answer as it was left (`AskDrafts`). */
    restore(answer: AskAnswer): void {
      if (this.secret) return;
      this.text = answer.text;
      const field = this.field;
      if (field.kind === "choice")
        this.picks = answer.picks.filter((pick) => field.options[Number(pick)]?.disabled === false);
    }

    /** A single choice's pick, '' for none: its radio group's value. */
    get single(): string {
      return this.picks[0] ?? "";
    }
    set single(pick: string) {
      this.picks = pick === "" ? [] : [pick];
    }

    value(): FieldValue {
      return this.field.kind === "choice"
        ? { kind: "choice", picks: new Set(this.picks.map(Number)), text: this.text }
        : { kind: "text", value: this.text };
    }
  }

  /** One card's answer while it is edited: `yes`, `no` or `skip`, as its
   *  radio group holds it. omp's default is no answer. */
  class CardEntry {
    readonly card: SwipeCard;
    /** Its index in the form's cards. */
    readonly index: number;
    verdict = $state<AskAnswers["cards"][number]>("skip");

    constructor(card: SwipeCard, index: number) {
      this.card = card;
      this.index = index;
    }
  }
</script>

<script lang="ts">
  // omp 19's ask form, whole: every section and its text in order, each field
  // in place, then each `<booldeck>` card with its content and a yes / no /
  // skip choice. omp asks a remote client one question at a time, its fields
  // first, then its cards, from `start`; the phone answers that question and
  // every later one at once. Earlier questions, and ones omp never asks, show
  // disabled and are not sent. `stepped`: one of those questions shows at a
  // time (`askSteps`), with the text that belongs to it; the rest stay
  // mounted out of sight, so every answer and mark waits for Back and Next.
  import { CheckboxGroup, RadioGroup, TextArea, TextField, type TextFieldType } from "@mystravil/hardpoint";
  import type { FormFieldAnswer } from "@omp-remote/protocol";
  import {
    type FormBlock,
    type TextField as FormTextField,
    type ChoiceOption,
    type HtmlForm,
    SKIP_CARD_LABEL,
    type FormSpan,
    cardLabels,
    cardQuestion,
    fieldTitles,
    formAnswers,
    validateField,
  } from "@omp-remote/protocol/ask-form";
  import { flushSync, untrack } from "svelte";
  import { askSteps } from "../../core/ask-steps";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import Figure from "./Figure.svelte";
  import { figurePalette } from "./figure-palette";
  import { drawSvg } from "./figure-svg";
  import { drawMermaid } from "./mermaid.svelte";

  interface Props {
    form: HtmlForm;
    /** The question omp asks now: an index into `form.fields`, or
     *  `form.fields.length` plus an index into `form.cards`. */
    start: number;
    /** While the answer is on its way. */
    disabled: boolean;
    /** One question at a time: only `step`'s question and its text show. */
    stepped?: boolean;
    /** The question shown when `stepped`: an index into `askSteps(form,
     *  start).steps`. `answer` moves it to the first question it marks. */
    step?: number;
    /** The answers as they were left, for a form of the same shape; the
     *  form's own defaults otherwise. Read once. */
    saved?: AskAnswers | undefined;
    /** The user changed an answer: `answers` says them all as they are now. */
    onedit(): void;
    /** Gives a drawing's open viewer its history entry (`ControlHandlers.onOverlay`). */
    onOverlay: OverlayOpener;
  }

  let { form, start, disabled, stepped = false, step = $bindable(0), saved, onedit, onOverlay }: Props = $props();
  const uid = $props.id();
  const palette = $derived(figurePalette());

  type ProseBlock = Exclude<FormBlock, { kind: "field" }>;

  /** Each field's answer, from omp's defaults; the card reads its form once. */
  const entries = new Map(
    untrack(() => form.fields.map((field, index) => [field, new FieldEntry(field, index)] as const)),
  );
  /** Each yes/no card's answer, skipped to start with. */
  const cards = untrack(() => form.cards.map((card, index) => new CardEntry(card, index)));
  /** The answers were put back as they were left. */
  const restored = untrack(() => {
    if (saved?.answers.length !== entries.size || saved.cards.length !== cards.length) return false;
    for (const entry of entries.values()) {
      const answer = saved.answers[entry.index];
      if (answer) entry.restore(answer);
    }
    for (const entry of cards) entry.verdict = saved.cards[entry.index] ?? "skip";
    return true;
  });
  /** omp's title of each field: its controls' accessible name. */
  const titles = $derived(fieldTitles(form));
  /** The questions omp asks from `start`, and where each part of the form shows. */
  const plan = $derived(askSteps(form, start));
  let root = $state<HTMLElement | null>(null);

  /** The first control of a field or card that takes focus: a group's tab stop, else a box. */
  const FIRST_CONTROL =
    '[role="radio"][tabindex="0"], [role="checkbox"]:not(:disabled), input:not(:disabled), textarea:not(:disabled)';

  /** Out of sight: one question shows at a time, and this part is not on its step. */
  function away(on: number | undefined): boolean {
    return stepped && on !== step;
  }

  function titleOf(field: FormField): string {
    return titles.get(field) || field.name || "Answer";
  }

  /** omp asks this field now or after the current one. */
  function sent(entry: FieldEntry): boolean {
    return plan.fields[entry.index] !== undefined;
  }

  /** omp asks this card now or after the current question. */
  function cardSent(entry: CardEntry): boolean {
    return plan.cards[entry.index] !== undefined;
  }

  function optionText(option: ChoiceOption): string {
    return option.label.map((span) => span.text).join("") || option.value;
  }

  function numeric(field: FormTextField): boolean {
    return field.type === "number" || field.type === "range";
  }

  /** Hardpoint's input for the form's type: a number takes text with a number keyboard. */
  function inputType(type: string): TextFieldType {
    return type === "email" || type === "url" || type === "tel" || type === "password" ? type : "text";
  }

  /** A number field's bounds, which a text input cannot hold. */
  function numberHint(field: FormTextField): string | undefined {
    if (!numeric(field)) return undefined;
    const { min, max } = field;
    if (min !== undefined && max !== undefined) return `A number from ${min} to ${max}`;
    if (min !== undefined) return `A number, at least ${min}`;
    if (max !== undefined) return `A number, at most ${max}`;
    return "A number";
  }

  /** omp's remote dialog cannot leave a single choice empty, required or not. */
  function phoneError(entry: FieldEntry): string | undefined {
    const field = entry.field;
    if (field.kind !== "choice" || field.multi) return undefined;
    const picked = entry.picks.some((pick) => field.options[Number(pick)]?.disabled === false);
    return picked || (field.other && entry.text.trim() !== "") ? undefined : "Choose one";
  }

  /** The user changed an answer: an update reload must not drop the form. */
  let changed = $state(restored);

  /** A pick replaces a single choice's own answer. */
  function picked(entry: FieldEntry): void {
    edited(entry);
    if (entry.field.kind === "choice" && !entry.field.multi) entry.text = "";
  }

  /** An own answer replaces a single choice's pick; a multi-choice adds it. */
  function typed(entry: FieldEntry): void {
    edited(entry);
    if (entry.field.kind === "choice" && !entry.field.multi) entry.picks = [];
  }

  function edited(entry: FieldEntry): void {
    entry.error = undefined;
    changed = true;
    onedit();
  }

  /** Every field's and card's answer as it is now, to be left for later. */
  export function answers(): Pick<AskAnswers, "answers" | "cards"> {
    return {
      answers: [...entries.values()].map((entry) => ({
        picks: [...entry.picks],
        text: entry.secret ? "" : entry.text,
      })),
      cards: cards.map((entry) => entry.verdict),
    };
  }

  /** Mark what is wrong with a field's answer, as Send checks it; true when nothing is. */
  function check(entry: FieldEntry, value = entry.value()): boolean {
    entry.error = validateField(entry.field, value) ?? phoneError(entry);
    return entry.error === undefined;
  }

  /** Focus the first control in the field or card `selector` finds. */
  function focusIn(selector: string): void {
    root?.querySelector(selector)?.querySelector<HTMLElement>(FIRST_CONTROL)?.focus();
  }

  function focusField(entry: FieldEntry): void {
    focusIn(`[data-field="${entry.index}"]`);
  }

  /** Check the question `step` shows, as Send checks it; false after marking
   *  what is wrong and focusing it. A card has nothing to check. */
  export function checkStep(): boolean {
    const current = plan.steps[step];
    const field = current?.kind === "field" ? form.fields[current.index] : undefined;
    const entry = field && entries.get(field);
    if (entry === undefined || check(entry)) return true;
    flushSync();
    focusField(entry);
    return false;
  }

  /** Focus the first control of the question `step` shows. */
  export function focusStep(): void {
    const current = plan.steps[step];
    if (current !== undefined)
      focusIn(current.kind === "field" ? `[data-field="${current.index}"]` : `[data-card="${current.index}"]`);
  }

  /** The answers to send, from the question omp asks now on; undefined after
   *  marking what is wrong and focusing the first such field, whose step
   *  then shows. */
  export function answer(): FormFieldAnswer[] | undefined {
    const values = new Map<FormField, FieldValue>();
    let invalid: FieldEntry | undefined;
    for (const entry of entries.values()) {
      if (!sent(entry)) continue;
      const value = entry.value();
      values.set(entry.field, value);
      if (!check(entry, value)) invalid ??= entry;
    }
    const verdicts = new Map<SwipeCard, boolean>();
    for (const entry of cards)
      if (entry.verdict !== "skip") verdicts.set(entry.card, entry.verdict === "yes");
    if (invalid === undefined) return formAnswers(form, start, values, verdicts);
    step = plan.fields[invalid.index] ?? step;
    // The messages and aria-invalid are on the page, and its step shows, before focus lands.
    flushSync();
    focusField(invalid);
    return undefined;
  }
</script>

{#snippet spans(list: FormSpan[])}{#each list as span, at (at)}{#if span.style === "strong"}<strong>{span.text}</strong
      >{:else if span.style === "em"}<em>{span.text}</em>{:else if span.style === "code"}<code>{span.text}</code
      >{:else if span.style === "mark"}<mark>{span.text}</mark>{:else}{span.text}{/if}{/each}{/snippet}

<!-- `question`: the block is a card's question, its first text block.
     `hidden`: it belongs to another step. -->
{#snippet prose(block: ProseBlock, question = false, hidden = false)}
  <div class="hp-prose" {hidden}>
    {#if block.kind === "text"}
      {#if block.heading}
        <h4>{@render spans(block.spans)}</h4>
      {:else}
        <p class={[question && "ask-question"]}>{@render spans(block.spans)}</p>
      {/if}
    {:else if block.kind === "list"}
      {#if block.ordered}
        <ol>
          {#each block.items as item, at (at)}<li>{@render spans(item)}</li>{/each}
        </ol>
      {:else}
        <ul>
          {#each block.items as item, at (at)}<li>{@render spans(item)}</li>{/each}
        </ul>
      {/if}
    {:else if block.kind === "pre"}
      <!-- A block wider than the column scrolls sideways in its box, which takes focus. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre tabindex="0">{block.text}</pre>
    {:else if block.kind === "mermaid"}
      {@const figure = drawMermaid(block.source, palette)}
      {#if figure}
        <Figure picture={figure} {onOverlay}>
          {#snippet fallback()}{@render diagramSource(block.source)}{/snippet}
        </Figure>
      {:else}
        {@render diagramSource(block.source)}
      {/if}
    {:else if block.kind === "table"}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="hp-prose-scroll" tabindex="0">
        <table>
          {#if block.headerRows > 0}
            <thead>
              {#each block.rows.slice(0, block.headerRows) as row, r (r)}
                <tr>
                  {#each row as cell, c (c)}<th>{@render spans(cell)}</th>{/each}
                </tr>
              {/each}
            </thead>
          {/if}
          <tbody>
            {#each block.rows.slice(block.headerRows) as row, r (r)}
              <tr>
                {#each row as cell, c (c)}<td>{@render spans(cell)}</td>{/each}
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {:else if block.kind === "svg"}
      {@const figure = drawSvg(block.markup, palette)}
      {#if figure}
        <Figure picture={figure} {onOverlay}>
          {#snippet fallback()}{@render pictureName(block.alt)}{/snippet}
        </Figure>
      {:else}
        {@render pictureName(block.alt)}
      {/if}
    {:else if /^data:image\//i.test(block.src)}
      <!-- The host puts the image files a form names into its HTML. -->
      <Figure picture={{ src: block.src, label: block.alt || "Image" }} {onOverlay}>
        {#snippet fallback()}{@render pictureName(block.alt)}{/snippet}
      </Figure>
    {:else}
      {@render pictureName(block.alt)}
    {/if}
  </div>
{/snippet}

<!-- A diagram the renderer does not know, or while it loads. -->
{#snippet diagramSource(source: string)}
  <p class="ask-caption">Mermaid diagram</p>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <pre tabindex="0">{source}</pre>
{/snippet}

<!-- A picture that is not drawn (the policy loads no remote image): its alt text stands in. -->
{#snippet pictureName(alt: string)}
  <p class="ask-image">{alt ? `Image: ${alt}` : "Image"}</p>
{/snippet}

<!-- `hidden`: it is another step's question, or no step's. -->
{#snippet field(entry: FieldEntry, hidden: boolean)}
  {@const title = titleOf(entry.field)}
  {@const locked = disabled || !sent(entry)}
  {@const nameId = `${uid}-name-${entry.index}`}
  {#if entry.field.kind === "choice"}
    {@const choice = entry.field}
    {@const items = choice.options.map((option, at) => ({
      value: String(at),
      label: optionText(option),
      disabled: option.disabled,
    }))}
    <!-- The group's name is omp's title: a select's own label shows; any other
         title is the text around the group, so it is named out of sight. -->
    {#snippet legend()}
      {#if choice.label.length > 0}
        <span id={nameId}>{@render spans(choice.label)}</span>
      {:else}
        <span id={nameId} class="hp-visually-hidden">{title}</span>
      {/if}
    {/snippet}
    <div class="ask-field" data-field={entry.index} {hidden}>
      {#if choice.multi}
        <CheckboxGroup
          {legend}
          {items}
          disabled={locked}
          error={entry.error}
          bind:value={entry.picks}
          onValueChange={() => picked(entry)}
        />
      {:else}
        <RadioGroup
          {legend}
          {items}
          disabled={locked}
          error={entry.error}
          bind:value={entry.single}
          onValueChange={() => picked(entry)}
        />
      {/if}
      {#if choice.other}
        <TextArea
          label="Other answer"
          class="question-input"
          rows={1}
          autocomplete="off"
          aria-describedby={nameId}
          disabled={locked}
          bind:value={entry.text}
          oninput={() => typed(entry)}
        />
      {/if}
    </div>
  {:else}
    {@const text = entry.field}
    <div class={["ask-field", text.multiline && "ask-multiline"]} data-field={entry.index} {hidden}>
      <!-- Its label as the form shows it; the control's name, omp's title, says the same. -->
      {#if text.label.length > 0}
        <p class="ask-label" aria-hidden="true">{@render spans(text.label)}</p>
      {/if}
      {#if text.multiline}
        <TextArea
          label={title}
          rows={text.rows}
          placeholder={text.placeholder || undefined}
          minlength={text.minLength}
          maxlength={text.maxLength}
          required={text.required}
          autocomplete="off"
          disabled={locked}
          error={entry.error}
          bind:value={entry.text}
          oninput={() => edited(entry)}
        />
      {:else}
        <TextField
          label={title}
          labelHidden
          type={inputType(text.type)}
          inputmode={numeric(text) ? "decimal" : undefined}
          hint={numberHint(text)}
          placeholder={text.placeholder || undefined}
          minlength={text.minLength}
          maxlength={text.maxLength}
          required={text.required}
          autocomplete="off"
          disabled={locked}
          error={entry.error}
          bind:value={entry.text}
          oninput={() => edited(entry)}
        />
      {/if}
    </div>
  {/if}
{/snippet}

<!-- `on`: the step each block shows on (`SectionSteps.blocks`). -->
{#snippet blocks(list: FormBlock[], on: (number | undefined)[])}
  {#each list as block, at (at)}
    {#if block.kind === "field"}
      {@const entry = entries.get(block.field)}
      {#if entry}{@render field(entry, away(on[at]))}{/if}
    {:else}
      {@render prose(block, false, away(on[at]))}
    {/if}
  {/each}
{/snippet}

{#snippet card(entry: CardEntry)}
  {@const [yes, no] = cardLabels(entry.card)}
  {@const question = entry.card.blocks.findIndex((block) => block.kind === "text")}
  <div class="ask-card" data-card={entry.index} hidden={away(plan.cards[entry.index])}>
    {#each entry.card.blocks as block, at (at)}
      {#if block.kind !== "field"}{@render prose(block, at === question)}{/if}
    {/each}
    {#if entry.card.name !== ""}
      <!-- The group's name is omp's title for the card: its text shows it, so
           it is named out of sight unless the card has no content. -->
      {#snippet legend()}
        <span class={[entry.card.blocks.length > 0 && "hp-visually-hidden"]}>{cardQuestion(entry.card)}</span>
      {/snippet}
      <RadioGroup
        {legend}
        items={[
          { value: "yes", label: yes },
          { value: "no", label: no },
          { value: "skip", label: SKIP_CARD_LABEL },
        ]}
        disabled={disabled || !cardSent(entry)}
        bind:value={entry.verdict}
        onValueChange={() => {
          changed = true;
          onedit();
        }}
      />
    {/if}
  </div>
{/snippet}

<div class="ask-form" bind:this={root} data-draft={changed ? "" : undefined}>
  <!-- One at a time, a section shows on the steps it has something on, its
       title or legend with it on each. -->
  {#each form.sections as section, at (at)}
    {@const place = plan.sections[at]}
    {@const shown = !stepped || place?.shows.has(step) === true}
    {#if section.fieldset}
      <fieldset class="ask-fieldset" hidden={!shown}>
        {#if section.title.length > 0}
          <legend class="ask-legend">{@render spans(section.title)}</legend>
        {/if}
        <div class="ask-blocks">{@render blocks(section.blocks, place?.blocks ?? [])}</div>
      </fieldset>
    {:else}
      <div class="ask-blocks" hidden={!shown}>
        {#if section.title.length > 0}
          <h4 class="ask-title">{@render spans(section.title)}</h4>
        {/if}
        {@render blocks(section.blocks, place?.blocks ?? [])}
      </div>
    {/if}
  {/each}
  {#if cards.length > 0}
    <div class="ask-cards" hidden={stepped && plan.steps[step]?.kind !== "card"}>
      {#each cards as entry (entry.index)}{@render card(entry)}{/each}
    </div>
  {/if}
</div>

<style>
  /* The form as its HTML lays it out: sections 24px apart, the blocks of one
     16px apart. Line breaks in its text stay. */
  .ask-form {
    display: grid;
    gap: var(--space-6);
    min-width: 0;
    white-space: pre-line;
  }
  .ask-blocks {
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }
  .ask-legend,
  .ask-title,
  .ask-label {
    margin: 0;
    font-size: var(--type-body);
    font-weight: 500;
    line-height: 24px;
    overflow-wrap: anywhere;
  }
  /* A fieldset is a ruled box with its legend as the first line inside. It
     stays a block: WebKit keeps a legend on the border in a grid fieldset. */
  .ask-fieldset {
    min-width: 0;
    margin: 0;
    padding: var(--space-4);
    border: 1px solid var(--border);
  }
  /* Floated, the legend leaves the top border for the box's first line. */
  .ask-legend {
    float: left;
    width: 100%;
    margin-bottom: var(--space-4);
    padding: 0;
  }
  .ask-legend + .ask-blocks {
    clear: both;
  }
  .ask-form strong {
    font-weight: 600;
  }
  .ask-form code {
    font-family: var(--mono);
    font-size: 0.875em;
  }
  .ask-form mark {
    background: var(--surface-band);
    color: inherit;
  }
  .ask-field {
    display: grid;
    gap: var(--space-3);
    min-width: 0;
  }
  .ask-question {
    font-weight: 500;
  }
  .ask-image,
  .ask-caption {
    color: var(--muted);
  }
  /* Each yes/no card is a ruled box: its content, then its choice. */
  .ask-cards {
    display: grid;
    gap: var(--space-4);
    min-width: 0;
  }
  .ask-card {
    display: grid;
    gap: var(--space-4);
    min-width: 0;
    padding: var(--space-4);
    border: 1px solid var(--border);
  }
  /* A text area's name is the field's title, which the text around it shows:
     Hardpoint's caps label above the well stays for screen readers only. */
  .ask-multiline :global(.hp-text-area > label) {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
  @media (max-width: 599px) {
    .ask-fieldset,
    .ask-card {
      padding: var(--space-3);
    }
  }
</style>
