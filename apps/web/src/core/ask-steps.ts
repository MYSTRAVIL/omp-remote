import {
  type FormField,
  type ParsedForm,
  asksField,
} from "@omp-remote/protocol/ask-form";

/** One question of an ask shown one at a time: a field or a yes/no card, by
 *  its index in `form.fields` or `form.cards`. */
export type AskStep =
  | { kind: "field"; index: number }
  | { kind: "card"; index: number };

/** Where one section of a form shows when its questions go one at a time.
 *  A step is an index into `AskSteps.steps`; undefined is no step: a field
 *  omp does not ask from here, hidden. */
export interface SectionSteps {
  /** Each of its blocks, in order. */
  blocks: (number | undefined)[];
  /** Every step it shows on: each of its blocks' steps, and the step its
   *  title or legend belongs to. Its title shows on each of them, once. */
  shows: ReadonlySet<number>;
}

/** A form laid out one question at a time (`askSteps`). */
export interface AskSteps {
  /** The questions omp asks from `start` on, in its order: each field it
   *  asks, then each named card. */
  steps: AskStep[];
  /** By field index: its step, or undefined when omp does not ask it from `start`. */
  fields: (number | undefined)[];
  /** By card index: its step, or undefined when omp does not ask it from `start`. */
  cards: (number | undefined)[];
  /** By section index: where it and its blocks show. */
  sections: SectionSteps[];
}

/**
 * `form` asked from position `start` (`findQuestionField`), one question per
 * step: each field omp asks from there (`asksField`), then each named card
 * from there, in omp's order. A card's step shows the card; a field's step
 * shows the field and the form text that belongs to it, as omp's
 * `fieldContexts` hands it out, block by block: a section's title and its
 * text go to the next field asked; text between a group's options stays with
 * the group until its last option, unless a field asked sits among them; text
 * after the last field asked goes to that field. Only a field asked owns
 * text, so text before `start` and around fields omp does not ask goes on to
 * the next field asked. Unlike `fieldContexts`, the block that is a field's
 * title stays with it: on screen it is the question. Without a field asked
 * (a form of cards, or one asked at a card) the form's text shows with the
 * first card. A section's title or legend also shows on every other step
 * that shows something of the section, so the reader keeps their place.
 */
export function askSteps(form: ParsedForm, start: number): AskSteps {
  const steps: AskStep[] = [];
  const fields = form.fields.map((field, index) => {
    if (index < start || !asksField(field)) return undefined;
    steps.push({ kind: "field", index });
    return steps.length - 1;
  });
  const cards = form.cards.map((card, index) => {
    if (form.fields.length + index < start || card.name === "")
      return undefined;
    steps.push({ kind: "card", index });
    return steps.length - 1;
  });
  const stepOf = new Map<FormField, number | undefined>(
    form.fields.map((field, index) => [field, fields[index]]),
  );

  const titles: (number | undefined)[] = form.sections.map(() => undefined);
  const blocks = form.sections.map((section) =>
    section.blocks.map((): number | undefined => undefined),
  );
  /** Text waiting for the next field asked: a section's title (`block`
   *  undefined) or one of its blocks. */
  let waiting: { section: number; block?: number }[] = [];
  const place = (step: number | undefined): void => {
    for (const { section, block } of waiting) {
      if (block === undefined) titles[section] = step;
      else {
        const list = blocks[section];
        if (list) list[block] = step;
      }
    }
    waiting = [];
  };
  let last: number | undefined;
  for (const [index, section] of form.sections.entries()) {
    const own = blocks[index] ?? [];
    if (section.title.length > 0) waiting.push({ section: index });
    // The field asked whose options the text sits between, until `ownerEnd`.
    let owner: number | undefined;
    let ownerEnd = 0;
    for (const [at, block] of section.blocks.entries()) {
      if (block.kind === "field") {
        const step = stepOf.get(block.field);
        if (step === undefined) continue;
        own[at] = step;
        place(step);
        last = step;
        owner = step;
        const end = block.optionsEnd ?? 0;
        const intervening = section.blocks.some(
          (later, after) =>
            after > at &&
            after < end &&
            later.kind === "field" &&
            stepOf.get(later.field) !== undefined,
        );
        ownerEnd = intervening ? 0 : end;
        continue;
      }
      if (owner !== undefined && at < ownerEnd) own[at] = owner;
      else waiting.push({ section: index, block: at });
    }
  }
  place(last ?? (steps.length > 0 ? 0 : undefined));

  const sections = form.sections.map((section, index): SectionSteps => {
    const title = section.title.length > 0 ? titles[index] : undefined;
    const own = blocks[index] ?? [];
    const shows = new Set<number>();
    for (const step of [title, ...own]) if (step !== undefined) shows.add(step);
    return { blocks: own, shows };
  });
  return { steps, fields, cards, sections };
}
