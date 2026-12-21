// omp 19's `ask` form, read the way omp reads it. omp 19 asks with one HTML
// form; a remote client gets it one question at a time (a `select` per choice
// field, an `editor` per text field, then a `select` per `<booldeck>` card).
// The phone renders the whole form from the HTML and answers every question
// at once, so it must see exactly the fields, cards, titles and option labels
// omp's own dialog will ask for. The IPC bridge's shadow `ask` reads the same
// form to ask the phone and to build omp's own result from the answer.
//
// The form reader is omp's own: `tools/html-form/parse.ts` (the tree, the
// sections, the fields and cards) and `data.ts` (questions, submitted data,
// context, answers), imported from `@oh-my-pi/pi-coding-agent`, which bundles
// outside Bun since omp 19.8.3 (#23299). This module keeps what omp does not
// ship in a bundleable module: the parts of the collab form dialog
// (`modes/controllers/extension-ui-controller.ts`, `#runGuestForm`) that decide
// titles, labels and validation, the walk's positions and the phone's reply,
// and the checks `tools/ask.ts` refuses a form by (omp 19.8.6).

import {
  choiceValue,
  fieldError,
  fieldQuestions,
  cardQuestion as ompCardQuestion,
  textValue,
} from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import type {
  ChoiceField,
  FormField,
  HtmlForm,
  SwipeCard,
} from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import type { FormFieldAnswer, InteractionQuestion } from "./frames";

export type {
  ChoiceField,
  ChoiceOption,
  FormBlock,
  FormField,
  FormSection,
  FormSpan,
  HtmlForm,
  SwipeCard,
  TextField,
} from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
export { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";

/** What one field holds while the user edits: picks are indexes into `field.options`. */
export type FieldValue =
  | { kind: "choice"; picks: Set<number>; text: string }
  | { kind: "text"; value: string };

type ChoiceValue = Extract<FieldValue, { kind: "choice" }>;

/** omp's own answers in a field's select, which field labels never take. */
const OTHER_LABEL = "Other (type your own)";
const NEXT_LABEL = "Next →";
/** omp's own entries that may follow a select's field labels. */
const TRAILING_LABELS: ReadonlySet<string> = new Set([
  OTHER_LABEL,
  NEXT_LABEL,
  "Chat about this",
]);
/** omp's own entry after a card's two sides: it leaves the card unanswered. */
export const SKIP_CARD_LABEL = "Skip";

// ---------------------------------------------------------------------------
// omp's titles, labels and checks (the collab dialog)

/** omp's `sanitizeCarriageReturns`: CRLF to LF, other carriage-return runs to a space. */
function flattenCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text.replaceAll("\r\n", "\n").replace(/\r+/g, " ");
}

/** omp's `disambiguateDisplayLabels`: a label already taken (the reserved ones included) gets
 *  ` (2)`, ` (3)` … */
function uniqueLabels(
  labels: readonly string[],
  reserved: readonly string[],
): string[] {
  const taken = new Set(reserved);
  return labels.map((raw) => {
    const label = flattenCarriageReturns(raw);
    let unique = label;
    for (let count = 2; taken.has(unique); count++)
      unique = `${label} (${count})`;
    taken.add(unique);
    return unique;
  });
}

/** omp's title for each field's select or editor (`fieldQuestions`, then
 *  `sanitizeCarriageReturns`), keyed by field. */
export function fieldTitles(form: HtmlForm): Map<FormField, string> {
  const titles = new Map<FormField, string>();
  for (const [field, question] of fieldQuestions(form))
    titles.set(field, flattenCarriageReturns(question));
  return titles;
}

/** Indexes into field.options of the enabled ones, in order. */
export function enabledOptions(field: ChoiceField): number[] {
  return field.options.flatMap((option, index) =>
    option.disabled ? [] : [index],
  );
}

/** omp's select labels for the enabled options (carriage returns flattened, trimmed label or value, made unique against the two reserved labels). */
export function optionLabels(field: ChoiceField): string[] {
  return uniqueLabels(
    enabledOptions(field).map((index) => {
      const option = field.options[index];
      if (!option) return "";
      return flattenCarriageReturns(
        spansText(option.label).trim() || option.value,
      );
    }),
    [OTHER_LABEL, NEXT_LABEL],
  );
}

/** Whether omp asks this field at all (named; a choice needs an enabled option or `other`). */
export function asksField(field: FormField): boolean {
  if (!field.name) return false;
  return (
    field.kind === "text" ||
    field.other ||
    field.options.some((option) => !option.disabled)
  );
}

function initialChoice(field: ChoiceField): ChoiceValue {
  // As omp's form: every checked box; a single choice keeps its last checked.
  const picks = new Set<number>();
  for (const [index, option] of field.options.entries()) {
    if (!option.checked) continue;
    if (!field.multi) picks.clear();
    picks.add(index);
  }
  return { kind: "choice", picks, text: "" };
}

/** The starting value of a field: checked options, empty other text; a text field's value. */
export function initialValue(field: FormField): FieldValue {
  return field.kind === "choice"
    ? initialChoice(field)
    : { kind: "text", value: field.value };
}

/** omp's validation message (`fieldError`) for the value, or undefined when valid. A choice is empty when it has no enabled pick and no trimmed `other` text. */
export function validateField(
  field: FormField,
  value: FieldValue,
): string | undefined {
  if (field.kind === "text") {
    const entered = value?.kind === "text" ? value.value : field.value;
    // omp's editor answer: a single-line field's line breaks become spaces.
    return fieldError(
      field,
      textValue(
        field,
        field.multiline ? entered : entered.replace(/[\r\n]+/g, " "),
      ),
    );
  }
  const { picks, text } =
    value?.kind === "choice" ? value : initialChoice(field);
  return fieldError(field, choiceValue(field, picks, text));
}

/** Whether omp's select labels are the field's labels, then only omp's own entries. */
function sameLabels(own: readonly string[], asked: readonly string[]): boolean {
  return (
    asked.length >= own.length &&
    own.every((label, index) => asked[index] === label) &&
    asked.slice(own.length).every((label) => TRAILING_LABELS.has(label))
  );
}

/** omp's title for a card's select (`cardQuestion`, then
 *  `sanitizeCarriageReturns`): its first text block, else its first
 *  picture's alt text, else its name. */
export function cardQuestion(card: SwipeCard): string {
  return flattenCarriageReturns(ompCardQuestion(card));
}

/** omp's select labels for a card's two sides, made unique against `Skip`. */
export function cardLabels(card: SwipeCard): [yes: string, no: string] {
  const [yes = card.yes, no = card.no] = uniqueLabels(
    [card.yes, card.no],
    [SKIP_CARD_LABEL],
  );
  return [yes, no];
}

// omp walks a remote client through every field asksField takes, in order,
// then through every named card. A position in that walk is an index into
// form.fields, or form.fields.length plus an index into form.cards.

/** The named cards omp asks from position `from` on. */
function askedCards(form: HtmlForm, from: number): SwipeCard[] {
  return form.cards
    .slice(Math.max(0, from - form.fields.length))
    .filter((card) => card.name !== "");
}

/** How many questions omp asks from position `from` on. */
export function askedCount(form: HtmlForm, from: number): number {
  return (
    form.fields.slice(from).filter(asksField).length +
    askedCards(form, from).length
  );
}

/** The position omp asks in `question`, or undefined. A field matches by its
 *  title, and a choice by the question's option labels minus trailing
 *  `Other (type your own)`/`Next →`/`Chat about this` equal to optionLabels;
 *  an editor question has no options and matches a text field. A named card
 *  matches by its title and exactly its two labels, then `Skip`. Several
 *  fields (or several cards) that match the same question are ambiguous: the
 *  answer would land on the wrong one, so there is no position. */
export function findQuestionField(
  form: HtmlForm,
  question: InteractionQuestion,
): number | undefined {
  const titles = fieldTitles(form);
  const asked = question.options?.map((option) => option.label);
  const matchesField = (field: FormField): boolean => {
    if (!asksField(field) || titles.get(field) !== question.question)
      return false;
    if (asked === undefined) return field.kind === "text";
    return field.kind === "choice" && sameLabels(optionLabels(field), asked);
  };
  const index = form.fields.findIndex(matchesField);
  if (index >= 0)
    return index === form.fields.findLastIndex(matchesField)
      ? index
      : undefined;
  if (asked === undefined) return undefined;
  const matchesCard = (card: SwipeCard): boolean => {
    if (card.name === "" || cardQuestion(card) !== question.question)
      return false;
    const labels = [...cardLabels(card), SKIP_CARD_LABEL];
    return (
      asked.length === labels.length &&
      labels.every((label, at) => asked[at] === label)
    );
  };
  const card = form.cards.findIndex(matchesCard);
  if (card < 0 || card !== form.cards.findLastIndex(matchesCard))
    return undefined;
  return form.fields.length + card;
}

/** The reply: every field from position `from` on that asksField, in order,
 *  built from `values` (missing value = initialValue), then every named card
 *  from there with its verdict from `verdicts` (missing = skipped). Choice
 *  picks map to indexes into optionLabels (enabled options only); `text` only
 *  when field.other and the trimmed text is non-empty. */
export function formAnswers(
  form: HtmlForm,
  from: number,
  values: ReadonlyMap<FormField, FieldValue>,
  verdicts: ReadonlyMap<SwipeCard, boolean>,
): FormFieldAnswer[] {
  const titles = fieldTitles(form);
  const fields = form.fields
    .slice(from)
    .filter(asksField)
    .map((field): FormFieldAnswer => {
      const title = titles.get(field) ?? flattenCarriageReturns(field.name);
      const value = values.get(field);
      if (field.kind === "text")
        return {
          kind: "text",
          title,
          value: value?.kind === "text" ? value.value : field.value,
        };
      const { picks, text } =
        value?.kind === "choice" ? value : initialChoice(field);
      const other = text.trim();
      return {
        kind: "choice",
        title,
        options: optionLabels(field),
        multi: field.multi,
        picks: enabledOptions(field).flatMap((option, index) =>
          picks.has(option) ? [index] : [],
        ),
        ...(field.other && other ? { text: other } : {}),
      };
    });
  const cards = askedCards(form, from).map((card): FormFieldAnswer => {
    const [yes, no] = cardLabels(card);
    const verdict = verdicts.get(card);
    return {
      kind: "card",
      title: cardQuestion(card),
      yes,
      no,
      ...(verdict === undefined ? {} : { verdict }),
    };
  });
  return fields.concat(cards);
}

// ---------------------------------------------------------------------------
// The checks omp's `ask` refuses a form by (tools/ask.ts), for a host that
// answers the form itself: the bridge's shadow `ask`.

/** A `<fieldset>` whose radios each carry a `name` of their own: its legend
 *  and those names. */
export interface SplitRadioFieldset {
  legend: string;
  names: string[];
}

/** omp's `splitRadioFieldsets`, which its `ask` refuses: fieldsets whose
 *  radios each sit in a group of their own, so a preselected one is
 *  submitted beside the user's pick as a second answer to one question. */
export function splitRadioFieldsets(form: HtmlForm): SplitRadioFieldset[] {
  const split: SplitRadioFieldset[] = [];
  for (const section of form.sections) {
    if (!section.fieldset) continue;
    const names: string[] = [];
    for (const block of section.blocks) {
      if (block.kind !== "field") continue;
      const field = block.field;
      if (field.kind !== "choice" || field.multi || field.select) continue;
      if (field.name && field.options.length === 1) names.push(field.name);
    }
    if (names.length > 1)
      split.push({ legend: spansText(section.title), names });
  }
  return split;
}

/** What keeps a `<booldeck>` form from being asked: named controls beside
 *  its cards, cards without a name (by their question, else `card N`) and
 *  names two cards share. */
export interface DeckProblems {
  fields: string[];
  unnamed: string[];
  duplicates: string[];
}

/** omp's `deckProblems`, which its `ask` refuses; undefined for a form
 *  without cards or with a sound deck. */
export function deckProblems(form: HtmlForm): DeckProblems | undefined {
  if (form.cards.length === 0) return undefined;
  const fields = [
    ...new Set(
      form.fields.flatMap((field) => (field.name ? [field.name] : [])),
    ),
  ];
  const unnamed = form.cards.flatMap((card, index) =>
    card.name ? [] : [ompCardQuestion(card) || `card ${index + 1}`],
  );
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of form.cards) {
    if (name && seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  if (fields.length === 0 && unnamed.length === 0 && duplicates.size === 0)
    return undefined;
  return { fields, unnamed, duplicates: [...duplicates] };
}
