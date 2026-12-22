// The IPC bridge's shadow `ask` on omp 19.4.3+'s one-form `ask`: which form a
// call asks (omp's `recoverAskHtml`), the forms omp refuses and its refusal
// text, the questions the phone gets, and omp's own data and result built
// from the phone's answer (omp's own form reader, `tools/html-form`). The desk
// keeps omp's native `ask` (`invokeTool`); the first answer wins
// (`runShadowAsk`).

import {
  type FormAnswer,
  type HtmlFormData,
  cardContext,
  choiceValue,
  defaultFormData,
  fieldContexts,
  fieldError,
  formAnswers,
  formContext,
  textValue,
} from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import type {
  FormFieldAnswer,
  InteractionQuestion,
  InteractionResponse,
} from "@omp-remote/protocol";
import {
  type DeckProblems,
  type FormField,
  type HtmlForm,
  SKIP_CARD_LABEL,
  type SplitRadioFieldset,
  type SwipeCard,
  asksField,
  cardLabels,
  cardQuestion,
  deckProblems,
  enabledOptions,
  fieldTitles,
  optionLabels,
  parseHtmlForm,
  splitRadioFieldsets,
} from "@omp-remote/protocol/ask-form";
import { withLocalImages } from "@omp-remote/protocol/local-image";
import { type InteractionRaiser, runShadowAsk } from "./interactions";

/** omp's `ask` result: its text and `details.answers`, as omp returns it. */
export interface AskToolResult {
  content: { type: "text"; text: string }[];
  details: { answers: FormAnswer[] };
  isError?: boolean;
}

/** Raises the phone's question and reports a reply that did not fit it. */
export interface AskRaiser extends InteractionRaiser {
  emitControlFailed(action: "interactionReply", message: string): void;
}

/** omp's refusals (`tools/ask.ts`), word for word. */
const INVALID_ASK_ERROR =
  "Error: ask takes one `html` string holding a <form>.";
const NO_NAMED_CONTROLS_ERROR =
  "Error: the form has no named controls. Put at least one <input>, <select> or <textarea> with a `name` attribute inside the <form>.";

/**
 * omp's `recoverAskHtml`: the form an `ask` call asks. Its `html`, a bare
 * string, or the pre-HTML `questions` list rebuilt as a form. omp hands its
 * own `ask` the raw arguments of a call that fails the schema, so the shadow
 * reads them as loosely as omp does.
 */
function recoverAskHtml(args: unknown): string | undefined {
  if (typeof args === "string") return args;
  if (typeof args !== "object" || args === null || Array.isArray(args))
    return undefined;
  if ("html" in args && typeof args.html === "string") return args.html;
  if (!("questions" in args) || !Array.isArray(args.questions))
    return undefined;
  const questions: unknown[] = args.questions;
  return questions.length > 0 ? legacyQuestionsHtml(questions) : undefined;
}

/** omp's `legacyQuestionsHtml`: `[{id, question, options, multi, recommended}]` as one form. */
function legacyQuestionsHtml(questions: unknown[]): string | undefined {
  const fieldsets: string[] = [];
  for (const [index, item] of questions.entries()) {
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item) ||
      !("question" in item) ||
      typeof item.question !== "string"
    )
      return undefined;
    const id = "id" in item ? item.id : undefined;
    const name = Bun.escapeHTML(
      typeof id === "string" && id ? id : `q${index + 1}`,
    );
    const kind = "multi" in item && item.multi === true ? "checkbox" : "radio";
    const options: unknown[] =
      "options" in item && Array.isArray(item.options) ? item.options : [];
    const recommended = "recommended" in item ? item.recommended : undefined;
    const inputs: string[] = [];
    for (const [optionIndex, option] of options.entries()) {
      const entry =
        typeof option === "object" && option !== null && !Array.isArray(option)
          ? option
          : undefined;
      const label = entry
        ? "label" in entry
          ? entry.label
          : undefined
        : option;
      if (typeof label !== "string") return undefined;
      const description =
        entry && "description" in entry && typeof entry.description === "string"
          ? ` — ${Bun.escapeHTML(entry.description)}`
          : "";
      const checked = recommended === optionIndex ? " checked" : "";
      inputs.push(
        `<label><input type="${kind}" name="${name}" value="${Bun.escapeHTML(label)}"${checked}> ${Bun.escapeHTML(label)}${description}</label>`,
      );
    }
    const control =
      inputs.length > 0
        ? inputs.join("")
        : `<textarea name="${name}"></textarea>`;
    fieldsets.push(
      `<fieldset><legend>${Bun.escapeHTML(item.question)}</legend>${control}</fieldset>`,
    );
  }
  return `<form>${fieldsets.join("")}</form>`;
}

/** omp's `ask-booldeck-invalid.md`, rendered. */
function deckRefusal({ fields, unnamed, duplicates }: DeckProblems): string {
  return [
    "Error: the <booldeck> deck cannot be asked:",
    ...(fields.length > 0
      ? [
          `- The form also has other controls (${fields.join(", ")}). A form with <booldeck> holds only cards; ask the rest in another call.`,
        ]
      : []),
    ...(unnamed.length > 0
      ? [
          `- Cards without a \`name\`: ${unnamed.join("; ")}. Each card's answer is submitted under its own name.`,
        ]
      : []),
    ...(duplicates.length > 0
      ? [
          `- Cards sharing a name: ${duplicates.join(", ")}. Give each card a name of its own.`,
        ]
      : []),
    "",
    "One card per yes/no question:",
    "```html",
    '<booldeck yes="Fix" no="Ignore">',
    '  <card name="n_plus_one"><p>N+1 queries in /orders</p></card>',
    '  <card name="stale_badge"><p>Badge count lags after logout</p></card>',
    "</booldeck>",
    "```",
    "",
    "Then call ask again.",
  ].join("\n");
}

/** omp's `ask-split-radio-groups.md`, rendered. */
function splitRadioRefusal(fieldsets: SplitRadioFieldset[]): string {
  return [
    "Error: a <fieldset> holds radios that each carry a different `name`, so each is a group of its own:",
    ...fieldsets.map(
      ({ legend, names }) =>
        `- ${legend ? `<fieldset> "${legend}"` : "An untitled <fieldset>"}: ${names.join(", ")}`,
    ),
    "",
    "A preselected radio of one group is submitted together with the user's pick in another, so the answer holds two values for one question. Give every option of a question the same `name` with its own `value`:",
    "```html",
    "<fieldset>",
    "  <legend>Session store</legend>",
    '  <label><input type="radio" name="store" value="sqlite" checked> SQLite</label>',
    '  <label><input type="radio" name="store" value="redis"> Redis</label>',
    "</fieldset>",
    "```",
    "",
    "Questions that really are separate get a <fieldset> each. Then call ask again.",
  ].join("\n");
}

/** omp's result for a refused form. */
function refusal(text: string, isError?: true): AskToolResult {
  return {
    content: [{ type: "text", text }],
    details: { answers: [] },
    ...(isError ? { isError } : {}),
  };
}

/** omp's result for a form it refuses to ask, checked in omp's order, or undefined. */
function askRefusal(form: HtmlForm): AskToolResult | undefined {
  const deck = deckProblems(form);
  if (deck) return refusal(deckRefusal(deck));
  if (
    !form.fields.some((field) => field.name) &&
    !form.cards.some((card) => card.name)
  )
    return refusal(NO_NAMED_CONTROLS_ERROR);
  const split = splitRadioFieldsets(form);
  if (split.length > 0) return refusal(splitRadioRefusal(split));
  return undefined;
}

/** omp's result for the submitted data (`ask-result.md`, rendered). */
function askResult(form: HtmlForm, data: HtmlFormData): AskToolResult {
  return {
    content: [
      { type: "text", text: `User answers:\n${JSON.stringify(data, null, 2)}` },
    ],
    details: { answers: formAnswers(form, data) },
  };
}

/** One question omp's one-at-a-time walk asks: a named field it can ask, then a named card. */
type AskedItem =
  | { kind: "field"; field: FormField; title: string }
  | { kind: "card"; card: SwipeCard; title: string; yes: string; no: string };

/** What omp asks a remote client, in its order, titled and labelled as omp's walk does. */
function askedItems(form: HtmlForm): AskedItem[] {
  const titles = fieldTitles(form);
  const fields = form.fields.filter(asksField).map(
    (field): AskedItem => ({
      kind: "field",
      field,
      title: titles.get(field) ?? field.name,
    }),
  );
  const cards = form.cards
    .filter((card) => card.name)
    .map((card): AskedItem => {
      const [yes, no] = cardLabels(card);
      return { kind: "card", card, title: cardQuestion(card), yes, no };
    });
  return fields.concat(cards);
}

/**
 * The phone's questions, one per asked item: a field's title and the form
 * text around it (`fieldContexts`), its options with the preselected ones
 * (`checked` for a multi-select, `recommended` for a single choice), and
 * `optionsOnly` when omp offers no `Other` for it; a card's question with the
 * form's text ahead of the first card, its two sides and `Skip`. The titles
 * and labels are omp's own, so the phone finds the form's first question and
 * shows the whole form.
 */
function askQuestions(
  form: HtmlForm,
  items: readonly AskedItem[],
): InteractionQuestion[] {
  const contexts = fieldContexts(form);
  let intro = formContext(form).join("\n\n");
  return items.map((item): InteractionQuestion => {
    if (item.kind === "card") {
      const context = [intro, cardContext(item.card)]
        .filter(Boolean)
        .join("\n\n");
      intro = "";
      return {
        question: item.title,
        options: [item.yes, item.no, SKIP_CARD_LABEL].map((label) => ({
          label,
        })),
        optionsOnly: true,
        ...(context ? { context } : {}),
      };
    }
    const { field } = item;
    const question: InteractionQuestion = { question: item.title };
    const context = contexts.get(field);
    if (context) question.context = context;
    if (field.kind === "text") return question;
    const enabled = enabledOptions(field);
    const preselected = (index: number): boolean =>
      field.options[index]?.checked === true;
    question.options = optionLabels(field).map((label) => ({ label }));
    if (field.multi) {
      question.multi = true;
      const checked = enabled.flatMap((index, row) =>
        preselected(index) ? [row] : [],
      );
      if (checked.length > 0) question.checked = checked;
    } else {
      // Several checked radios: the last wins, as in omp's dialog.
      const recommended = enabled.findLastIndex(preselected);
      if (recommended >= 0) question.recommended = recommended;
    }
    if (!field.other) question.optionsOnly = true;
    return question;
  });
}

/** The message for an answer that did not fit one question. */
function misfit(item: AskedItem, why: string): string {
  return `Your answer to "${item.title}" didn't fit: ${why}.`;
}

/** Why a choice answer did not fit: a single choice takes one option (or the
 *  user's own answer when omp offers `Other`), a multi-select only its options. */
function pickWhy(field: FormField): string {
  if (field.kind === "choice" && field.multi)
    return "pick only from its options";
  return field.kind === "choice" && field.other
    ? "pick one of its options or give your own answer"
    : "pick one of its options";
}

/** A single-line field takes no line breaks: omp's walk joins them with spaces. */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ");
}

/** Writes a choice's answer into `data` as omp's walk does: its value, or nothing. */
function setChoice(
  data: HtmlFormData,
  field: Extract<FormField, { kind: "choice" }>,
  checked: ReadonlySet<number>,
  other?: string,
): void {
  const value = choiceValue(
    field,
    checked,
    other === undefined ? undefined : oneLine(other),
  );
  if (value === undefined) Reflect.deleteProperty(data, field.name);
  else data[field.name] = value;
}

function setText(
  data: HtmlFormData,
  field: Extract<FormField, { kind: "text" }>,
  text: string,
): void {
  data[field.name] = textValue(field, field.multiline ? text : oneLine(text));
}

/**
 * One field of a whole-form reply into `data`, checked as the Collab
 * translator plays it into omp's walk: the same title, kind and labels, its
 * own text only where omp offers `Other`. A problem message otherwise.
 */
function takeFormField(
  data: HtmlFormData,
  item: AskedItem,
  answer: FormFieldAnswer,
): string | undefined {
  const different = misfit(item, "it answered a different question");
  if (answer.title !== item.title) return different;
  if (item.kind === "card") {
    if (
      answer.kind !== "card" ||
      answer.yes !== item.yes ||
      answer.no !== item.no
    )
      return different;
    if (answer.verdict !== undefined) data[item.card.name] = answer.verdict;
    return undefined;
  }
  const { field } = item;
  if (field.kind === "text") {
    if (answer.kind !== "text") return different;
    setText(data, field, answer.value);
    return undefined;
  }
  const labels = optionLabels(field);
  if (
    answer.kind !== "choice" ||
    answer.multi !== field.multi ||
    answer.options.length !== labels.length ||
    answer.options.some((label, at) => label !== labels[at])
  )
    return different;
  const enabled = enabledOptions(field);
  const checked = new Set<number>();
  for (const pick of answer.picks) {
    const index = enabled[pick];
    if (index === undefined) return misfit(item, pickWhy(field));
    checked.add(index);
  }
  const text = answer.text?.trim() ?? "";
  if (text && !field.other) return misfit(item, pickWhy(field));
  if (field.multi) {
    setChoice(data, field, checked, text || undefined);
    return undefined;
  }
  if (text) {
    setChoice(data, field, new Set(), text);
    return undefined;
  }
  const first = enabled[answer.picks[0] ?? -1];
  if (first === undefined) return misfit(item, pickWhy(field));
  setChoice(data, field, new Set([first]));
  return undefined;
}

/**
 * One answer of a question-by-question reply into `data`: a single choice is
 * one of its labels, else the user's own answer where omp offers `Other`; a
 * multi-select is its labels joined with ", " (longest label first, so a label
 * holding ", " wins over its prefix), any rest the user's own answer; a card
 * is one of its sides or `Skip`; a text field is its text. A problem message
 * otherwise.
 */
function takeAnswer(
  data: HtmlFormData,
  item: AskedItem,
  answer: string,
): string | undefined {
  if (item.kind === "card") {
    if (answer === item.yes) data[item.card.name] = true;
    else if (answer === item.no) data[item.card.name] = false;
    else if (answer !== SKIP_CARD_LABEL)
      return misfit(item, `answer ${item.yes}, ${item.no} or Skip`);
    return undefined;
  }
  const { field } = item;
  if (field.kind === "text") {
    setText(data, field, answer);
    return undefined;
  }
  const labels = optionLabels(field);
  const enabled = enabledOptions(field);
  if (!field.multi) {
    const index = enabled[labels.indexOf(answer)];
    if (index !== undefined) setChoice(data, field, new Set([index]));
    else if (field.other && answer.trim())
      setChoice(data, field, new Set(), answer);
    else return misfit(item, pickWhy(field));
    return undefined;
  }
  const candidates = labels
    .map((label, row) => ({ label, index: enabled[row] }))
    .sort((a, b) => b.label.length - a.label.length);
  const checked = new Set<number>();
  let rest = answer;
  while (rest.length > 0) {
    const match = candidates.find(
      ({ label }) => rest === label || rest.startsWith(`${label}, `),
    );
    if (match?.index === undefined) break;
    checked.add(match.index);
    rest = rest.slice(Math.min(rest.length, match.label.length + 2));
  }
  if (rest.trim() && !field.other) return misfit(item, pickWhy(field));
  setChoice(data, field, checked, rest);
  return undefined;
}

/**
 * Builds omp's form data from a phone reply, or says why it does not fit:
 * starts from the form's untouched data, writes every asked item's answer,
 * then checks every asked field against omp's rules. As omp's walk does, a
 * broken rule is flagged once: the same value sent back over it stands.
 */
class FormReply {
  readonly #form: HtmlForm;
  readonly #items: readonly AskedItem[];
  /** Fields whose rule was flagged, with the value flagged (as JSON). */
  readonly #flagged = new Map<FormField, string>();

  constructor(form: HtmlForm, items: readonly AskedItem[]) {
    this.#form = form;
    this.#items = items;
  }

  data(response: InteractionResponse): HtmlFormData | string {
    const items = this.#items;
    if (response.kind === "approval")
      return "Your answer didn't fit: this asks a question, not an approval.";
    const answers: readonly (FormFieldAnswer | string)[] =
      response.kind === "form" ? response.fields : response.answers;
    if (answers.length !== items.length) {
      const asks =
        items.length === 1 ? "1 question" : `${items.length} questions`;
      return `Your answer didn't fit: the form asks ${asks} and it answered ${answers.length}.`;
    }
    const data = defaultFormData(this.#form);
    for (const [index, item] of items.entries()) {
      const answer = answers[index] ?? "";
      const problem =
        typeof answer === "string"
          ? takeAnswer(data, item, answer)
          : takeFormField(data, item, answer);
      if (problem !== undefined) return problem;
    }
    for (const item of items) {
      if (item.kind !== "field") continue;
      const value = data[item.field.name];
      const error = fieldError(item.field, value);
      if (error === undefined) continue;
      const shown = JSON.stringify(value ?? null);
      if (this.#flagged.get(item.field) === shown) continue;
      this.#flagged.set(item.field, shown);
      return misfit(item, `${error.charAt(0).toLowerCase()}${error.slice(1)}`);
    }
    return data;
  }
}

/**
 * Answer a shadowed `ask` from the desk or the phone, whichever answers
 * first. The desk gets the raw arguments through omp's native `ask`
 * (`invokeLocal`). The phone gets one question per field and card omp asks,
 * with the whole form (`form.id` is the call), and its reply becomes omp's
 * own result: `User answers:` and the data as JSON, `details.answers`. A reply
 * that does not fit is no answer: the phone hears why (`controlError`) and is
 * asked again. A form omp refuses never reaches the phone: the desk gets it,
 * or without a desk the call gets omp's refusal.
 */
export function shadowAsk<T>(deps: {
  /** The interaction id; a re-ask raises the same. */
  id: string;
  toolCallId: string;
  params: unknown;
  /** Where the form's picture paths start from. */
  cwd: string;
  raiser?: AskRaiser;
  invokeLocal?: (signal: AbortSignal) => Promise<T>;
  signal?: AbortSignal;
}): Promise<T | AskToolResult> {
  const { id, toolCallId, params, cwd, raiser, invokeLocal, signal } = deps;
  // Nothing for the phone: the desk's own `ask`, else what omp would return.
  const alone = (result: AskToolResult): Promise<T | AskToolResult> =>
    invokeLocal
      ? runShadowAsk<T | AskToolResult>({ id, invokeLocal, signal })
      : Promise.resolve(result);
  const html = recoverAskHtml(params);
  if (html === undefined) return alone(refusal(INVALID_ASK_ERROR, true));
  const form = parseHtmlForm(html);
  const refused = askRefusal(form);
  if (refused) return alone(refused);
  const items = askedItems(form);
  // Named fields with nothing to pick: omp's walk asks nothing.
  if (items.length === 0) return alone(askResult(form, defaultFormData(form)));
  const reply = new FormReply(form, items);
  return runShadowAsk<T | AskToolResult>({
    id,
    remote: raiser && {
      raiser,
      payload: {
        kind: "ask",
        questions: askQuestions(form, items),
        form: { id: toolCallId, html: withLocalImages(cwd, html) },
      },
      answer: (response) => {
        const data = reply.data(response);
        if (typeof data !== "string") return askResult(form, data);
        raiser.emitControlFailed("interactionReply", data);
        return undefined;
      },
    },
    invokeLocal,
    signal,
  });
}
