<script lang="ts">
  // One pending request: a question (ask) or a tool approval, as a card in
  // the session's queue. Keyed by request id in the queue, so its answer
  // boxes, picks, caret and focus survive every streamed redraw. An ask of
  // several questions shows them one at a time when Settings says so: a
  // step bar above, Back and Next below, every question still mounted.
  import { Button, Progress } from "@mystravil/hardpoint";
  import type { FormFieldAnswer, InteractionFrame, InteractionResponse } from "@omp-remote/protocol";
  import { type HtmlForm, askedCount, findQuestionField, parseHtmlForm } from "@omp-remote/protocol/ask-form";
  import { flushSync, onDestroy, onMount, untrack } from "svelte";
  import type { AskAnswers, AskDrafts } from "../../core/ask-drafts";
  import type { QuestionLayout } from "../../core/chat-preferences";
  import type { OverlayOpener } from "../dialogs/dialog-state.svelte";
  import AskForm from "./AskForm.svelte";
  import Question from "./Question.svelte";
  import { DRAFT_SAVE_DELAY_MS } from "./composer";
  import { type QuestionControls, approvalChoices, tapAnswer, tapQuestion } from "./interaction-view";

  /** What `bind:this` on `AskForm.svelte` holds. */
  interface AskFormControls {
    /** The fields to send, or undefined after marking what is wrong. */
    answer(): FormFieldAnswer[] | undefined;
    /** False after marking what is wrong with the question its step shows. */
    checkStep(): boolean;
    /** Focus the first control of the question its step shows. */
    focusStep(): void;
    /** The answers as they are now, to be left for later. */
    answers(): Pick<AskAnswers, "answers" | "cards">;
  }

  interface Props {
    request: InteractionFrame;
    /** Answered, and keeping its place for the next part: it waits, faded. */
    held?: boolean;
    /** It took the place of an answered card: it fades in there. */
    followup?: boolean;
    /** How an ask of several questions shows: all at once (`form`), or one
     *  at a time (`steps`). */
    layout: QuestionLayout;
    /** Where the answers wait on this device until they are sent or the
     *  question is over (`AskDrafts`). */
    asks: AskDrafts;
    /** The session's machine, once known. */
    machineId?: string | undefined;
    /** Send the answer: true once it went, false when it could not. */
    onreply(response: InteractionResponse): Promise<boolean>;
    /** The answer went: the queue takes the card away before its redraw. */
    onsent(): void;
    /** Gives a form drawing's open viewer its history entry. */
    onOverlay: OverlayOpener;
  }

  let {
    request,
    held = false,
    followup = false,
    layout,
    asks,
    machineId,
    onreply,
    onsent,
    onOverlay,
  }: Props = $props();
  const uid = $props.id();
  const titleId = `${uid}-title`;
  const unsupportedId = `${uid}-unsupported`;

  const payload = $derived(request.payload);
  const choices = $derived(payload.kind === "approval" ? approvalChoices(payload) : []);
  const unsupported = $derived(choices.some((choice) => choice.decision === undefined));
  /** A lone single-answer question: a tap on an option sends it. */
  const tap = $derived(tapQuestion(payload));

  /** omp 19's form behind the ask, read again only when its HTML changes;
   *  undefined when there is none or it cannot be read. */
  const formHtml = $derived(payload.kind === "ask" ? payload.form?.html : undefined);
  const parsedForm = $derived(formHtml === undefined ? undefined : readForm(formHtml));
  /** The form and the question omp asks now; undefined keeps the question view. */
  const asked = $derived.by(() => {
    if (parsedForm === undefined || payload.kind !== "ask") return undefined;
    const question = payload.questions[0];
    const start = question && findQuestionField(parsedForm, question);
    return start === undefined ? undefined : { form: parsedForm, start };
  });
  /** How many questions the answer sends. */
  const count = $derived(
    asked ? askedCount(asked.form, asked.start) : payload.kind === "ask" ? payload.questions.length : 0,
  );
  /** One question at a time: Settings says so, and there are several. */
  const stepping = $derived(layout === "steps" && count > 1);
  /** The answers as this device kept them, read as the card shows. */
  const saved = untrack(() => asks.get(request, request.payload));
  /** The question shown while `stepping`, from 0. */
  let step = $state(untrack(() => Math.min(saved?.step ?? 0, Math.max(0, count - 1))));
  /** The step bar: a step change brings it into view. */
  let stepBar = $state<HTMLElement | null>(null);

  function readForm(html: string): HtmlForm | undefined {
    try {
      return parseHtmlForm(html);
    } catch {
      return undefined;
    }
  }

  function sendTapped(option: number): void {
    const response = tap && tapAnswer(tap, option);
    if (response) void send(response);
  }

  let form = $state<HTMLFormElement | null>(null);
  const questions: QuestionControls[] = [];
  let askForm = $state<AskFormControls | null>(null);
  /** The answer is on its way: every control waits. */
  let busy = $state(false);
  /** Every control waits: the answer is on its way, or went and the card
   *  holds its place for the next part. */
  const waiting = $derived(busy || held);
  /** What went wrong, or what is missing; shown under the card. */
  let status = $state("");
  /** How the answer is doing. It replaces the hint beside Send, so the card
   *  keeps its height from the tap to the next part. */
  const progress = $derived(busy ? "Sending…" : held ? "Sent." : "");
  /** False once the card is gone (sent, expired or answered elsewhere). */
  let active = true;
  /** Runs while an edit waits to be kept. */
  let saveTimer = 0;
  onDestroy(() => {
    active = false;
    // Nothing is kept now: the store may just have dropped a question that is
    // over, and its answers with it.
    window.clearTimeout(saveTimer);
  });

  /** An answer or the step changed: keep them once typing rests. */
  function edited(): void {
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(keep, DRAFT_SAVE_DELAY_MS);
  }

  /** Keep the edit still waiting, if one is. */
  function keep(): void {
    if (saveTimer === 0) return;
    window.clearTimeout(saveTimer);
    saveTimer = 0;
    const now = asked
      ? askForm?.answers()
      : { answers: questions.map((question) => question.draft()), cards: [] };
    if (now) asks.set(request, payload, { step, ...now }, machineId);
  }

  onMount(() => {
    const events = new AbortController();
    const options = { signal: events.signal };
    // Android may kill a backgrounded PWA without another event: keep it now.
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "hidden") keep();
      },
      options,
    );
    window.addEventListener("pagehide", keep, options);
    return () => events.abort();
  });

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (waiting || !active || payload.kind !== "ask") return;
    // Before the last question, Enter and the primary button go on.
    if (stepping && step < count - 1) {
      next();
      return;
    }
    if (asked && askForm) {
      // It shows the step of the first answer it marks.
      const fields = askForm.answer();
      if (fields === undefined) {
        status = "Check the marked answers before sending.";
        return;
      }
      void send({ kind: "form", fields });
      return;
    }
    const answers: string[] = [];
    for (const [index, question] of questions.entries()) {
      const answer = question.answer();
      if (answer === undefined) {
        if (stepping) show(index);
        status = "Answer each question before sending.";
        return;
      }
      answers.push(answer);
    }
    void send({ kind: "ask", answers });
  }

  /** Show question `to` and focus its first control, its start in view. */
  function show(to: number): void {
    step = to;
    edited();
    flushSync();
    stepBar?.scrollIntoView({ block: "nearest" });
    if (asked) askForm?.focusStep();
    else questions[to]?.focus();
  }

  /** On to the next question, once the one shown passes Send's check. */
  function next(): void {
    if (asked ? askForm?.checkStep() === false : questions[step]?.answer() === undefined) {
      status = asked ? "Check the marked answer before going on." : "Answer this question before going on.";
      return;
    }
    status = "";
    show(step + 1);
  }

  /** Back to the previous question, as it was left; nothing is checked. */
  function back(): void {
    status = "";
    show(step - 1);
  }

  async function send(response: InteractionResponse): Promise<void> {
    if (waiting || !active) return;
    busy = true;
    // Disabling the controls can drop focus; a failed send puts it back.
    const focused = document.activeElement;
    const textarea = focused instanceof HTMLTextAreaElement ? focused : undefined;
    const selectionStart = textarea?.selectionStart;
    const selectionEnd = textarea?.selectionEnd;
    const selectionDirection = textarea?.selectionDirection;
    const inputScroll = textarea?.scrollTop;
    status = "";
    try {
      const sent = await onreply(response);
      if (!active) return;
      if (sent) {
        window.clearTimeout(saveTimer);
        saveTimer = 0;
        asks.remove(request);
        // Main dismisses in the store. Do not show a stale form if its redraw is deferred.
        onsent();
      } else {
        status = "Not sent. Check the connection and try again; your answer is still here.";
      }
    } catch {
      if (active) status = "Not sent. Try again; your answer is still here.";
    } finally {
      busy = false;
      if (active) {
        // The controls take focus again only once they are enabled.
        flushSync();
        if (
          focused instanceof HTMLElement &&
          focused.isConnected &&
          form?.contains(focused) &&
          !form.closest("[hidden]") &&
          document.activeElement === document.body
        ) {
          if (held) {
            // The card waits for the next part, which takes focus from it.
            form.focus({ preventScroll: true });
          } else {
            focused.focus({ preventScroll: true });
            if (textarea && selectionStart !== undefined && selectionEnd !== undefined) {
              textarea.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
              textarea.scrollTop = inputScroll ?? 0;
            }
          }
        }
      }
    }
  }
</script>

<form
  bind:this={form}
  class={[
    "interaction-card",
    payload.kind === "ask" ? "interaction-ask" : "interaction-approval",
    held && "is-held",
    followup && "is-followup",
  ]}
  data-interaction-id={request.id}
  data-session-id={request.sessionId}
  tabindex="-1"
  novalidate
  aria-labelledby={titleId}
  aria-busy={busy ? "true" : undefined}
  onsubmit={submit}
>
  <div class="interaction-heading">
    <span class="attention-mark"></span>
    <h3 class="interaction-title" id={titleId}>
      {payload.kind === "ask" ? "Your input is needed" : "Approval needed"}
    </h3>
  </div>
  {#if payload.kind === "ask"}
    {#if stepping}
      <Progress
        bind:ref={stepBar}
        class="interaction-steps"
        label="Question"
        value={step + 1}
        max={count}
        segments={Math.min(count, 20)}
        valueText={`${step + 1} of ${count}`}
      />
    {/if}
    {#if asked}
      {#key asked.form}
        <AskForm
          bind:this={askForm}
          bind:step
          form={asked.form}
          start={asked.start}
          disabled={waiting}
          stepped={stepping}
          {saved}
          onedit={edited}
          {onOverlay}
        />
      {/key}
    {:else}
      {#each payload.questions as question, index (index)}
        <Question
          bind:this={questions[index]}
          {question}
          {index}
          count={payload.questions.length}
          disabled={waiting}
          ontap={tap ? sendTapped : undefined}
          stepped={stepping}
          hidden={stepping && index !== step}
          saved={asked === undefined && saved?.answers.length === payload.questions.length ? saved.answers[index] : undefined}
          onedit={edited}
          {onOverlay}
        />
      {/each}
    {/if}
    <div class="interaction-actions">
      {#if stepping}
        <Button type="button" class="interaction-back" disabled={waiting || step === 0} onclick={back}>Back</Button>
      {/if}
      {#if stepping && step < count - 1}
        <Button type="submit" variant="primary" class="interaction-next" disabled={waiting}>Next</Button>
      {:else}
        <Button type="submit" variant="primary" class="interaction-submit" disabled={waiting}>
          {count > 1 ? "Send answers" : "Send answer"}
        </Button>
      {/if}
      <!-- omp's own "Chat about this" choice in some ask dialogs hands the
           question back to the conversation and leaves the turn running. Text
           that matches no option cancels the ask and aborts the turn, so a
           skip is offered only when the agent names the exact label. omp's
           form dialog offers none. -->
      {#if payload.skipLabel !== undefined && !asked}
        {@const skipLabel = payload.skipLabel}
        <Button
          class="interaction-skip"
          title="Skip this question without stopping the turn. The agent is told you would rather talk it over."
          disabled={waiting}
          onclick={() => void send({ kind: "ask", answers: payload.questions.map(() => skipLabel) })}
        >
          Skip
        </Button>
      {/if}
      <span class="field-hint" aria-hidden={progress === "" ? undefined : "true"}>
        {progress ||
          (payload.skipLabel === undefined || asked
            ? "You can also answer at the terminal."
            : "Skip keeps the turn running. You can also answer at the terminal.")}
      </span>
    </div>
  {:else}
    <p class="approval-urgency">
      {payload.terminal
        ? "Waiting for your answer. You can also answer at the terminal."
        : "Time-sensitive. Unanswered approvals expire and block the tool."}
    </p>
    <p class="approval-tool hp-mono">{payload.tool}</p>
    {#if payload.reason !== undefined}
      <p class="approval-reason">{payload.reason}</p>
    {/if}
    {#if payload.input !== undefined}
      <details class="approval-input-details">
        <summary class="details-summary hp-mono">Tool input</summary>
        <pre class="approval-input hp-mono">{JSON.stringify(payload.input, null, 2) ?? ""}</pre>
      </details>
    {/if}
    <div class="interaction-actions">
      {#each choices as choice, index (index)}
        {@const decision = choice.decision}
        <Button
          class={[
            "approval-choice",
            decision === "deny" && "approval-deny",
            decision === undefined && "approval-unsupported",
          ]}
          variant={decision === "allow" ? "primary" : "secondary"}
          disabled={waiting || decision === undefined}
          aria-describedby={decision === undefined ? unsupportedId : undefined}
          onclick={() => {
            if (decision !== undefined) void send({ kind: "approval", decision, choice: choice.label });
          }}
        >
          {choice.label}
        </Button>
      {/each}
    </div>
    {#if unsupported}
      <p class="field-hint unsupported-choices" id={unsupportedId}>
        Some choices cannot be sent by this client. Use the terminal for those choices.
      </p>
    {/if}
  {/if}
  <p class="interaction-status" role="status" aria-live="polite">{status}</p>
  <!-- How the answer is doing, said aloud; out of the card's flow, so its
       text never changes the card's height. -->
  <span class="interaction-progress visually-hidden" role="status" aria-live="polite">{progress}</span>
</form>

<style>
  .interaction-card {
    position: relative;
    display: grid;
    gap: var(--space-6);
    min-width: 0;
    padding: var(--space-6);
    border: 1px solid var(--border);
    background: var(--surface);
    scroll-margin-top: var(--space-5);
    transition: opacity var(--dur-expand) var(--settle);
  }
  /* Answered, it keeps its place for the next part and steps back; the next
     part fades in where it stood. Opacity only: nothing around it moves. */
  .is-held {
    opacity: 0.55;
  }
  .is-followup {
    animation: interaction-in var(--dur-reveal) var(--settle);
  }
  @keyframes interaction-in {
    from {
      opacity: 0;
    }
  }
  /* Questions and approvals wait on the reader: a yellow tab on each card. */
  .interaction-card::before {
    content: "";
    position: absolute;
    top: -1px;
    left: var(--space-6);
    width: 38px;
    height: 3px;
    background: var(--warn);
  }
  .interaction-heading {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .attention-mark {
    flex: 0 0 8px;
    width: 8px;
    height: 12px;
    border: 1px solid var(--muted);
    border-top-width: 3px;
  }
  .interaction-title {
    margin: 0;
    color: var(--text);
    font-size: var(--type-dense);
    font-weight: 500;
    line-height: 20px;
  }
  .interaction-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3);
  }
  .interaction-actions .field-hint {
    flex: 1;
    min-width: 150px;
  }
  /* omp's grant labels name a directory and can be long. */
  .interaction-actions :global(.approval-choice) {
    flex: 1 1 100px;
    min-width: 90px;
    max-width: 100%;
    height: auto;
    min-height: var(--control-height);
    padding-block: var(--space-2);
    text-align: start;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  /* A choice this client cannot send: unmistakably off, with the reason on it. */
  .interaction-actions :global(.approval-unsupported) {
    border-style: dashed;
  }
  .interaction-actions :global(.approval-unsupported)::after {
    content: "terminal only";
    margin-left: var(--space-2);
    color: var(--muted);
  }
  .approval-urgency {
    margin: 0;
    padding-left: var(--space-3);
    border-left: 1px solid var(--muted);
    color: var(--muted);
    font-size: var(--type-caption);
    line-height: 18px;
  }
  .approval-tool {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .approval-reason {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .approval-input-details {
    border: 1px solid var(--border);
  }
  .details-summary {
    min-height: var(--hit-target);
    padding: var(--space-3);
    color: var(--muted);
    font-size: var(--type-caption);
    cursor: pointer;
  }
  .approval-input-details[open] .details-summary {
    background: var(--surface-hover);
  }
  @media (hover: hover) and (pointer: fine) {
    .details-summary:hover {
      background: var(--surface-hover);
      color: var(--text);
    }
  }
  .approval-input {
    margin: 0;
    padding: var(--space-3);
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .interaction-status {
    margin: 0;
  }
  @media (max-width: 599px) {
    .interaction-card {
      padding: var(--space-5) var(--space-4);
    }
  }
</style>
