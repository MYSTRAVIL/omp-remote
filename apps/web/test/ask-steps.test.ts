import { expect, test } from "bun:test";
import {
  type FormBlock,
  askedCount,
  parseHtmlForm,
} from "@omp-remote/protocol/ask-form";
import { type AskSteps, askSteps } from "../src/core/ask-steps";

/** What a block reads as: its text, or `field <name>` (`field -` unnamed). */
function name(block: FormBlock): string {
  if (block.kind === "field") return `field ${block.field.name || "-"}`;
  if (block.kind === "text")
    return block.spans.map((span) => span.text).join("");
  return block.kind;
}

/** `html` asked from `start`: each block by what it reads as, with the step
 *  it shows on (undefined: hidden), and each section title with every step
 *  it shows on. */
function layout(html: string, start: number) {
  const form = parseHtmlForm(html);
  const steps: AskSteps = askSteps(form, start);
  expect(steps.steps).toHaveLength(askedCount(form, start));
  const shown: [string, number | undefined | number[]][] = [];
  for (const [index, section] of form.sections.entries()) {
    const place = steps.sections[index];
    if (section.title.length > 0)
      shown.push([
        `title ${section.title.map((span) => span.text).join("")}`,
        [...(place?.shows ?? [])],
      ]);
    for (const [at, block] of section.blocks.entries())
      shown.push([name(block), place?.blocks[at]]);
  }
  return { form, steps, shown };
}

test("each field asked is a step with the text since the one before, its question included; text after the last goes to it", () => {
  const { steps, shown } = layout(
    `<form><p>Intro</p><p>Which lane?</p>
      <label><input type="radio" name="lane" value="1"> Fast</label>
      <label><input type="radio" name="lane" value="2"> Safe</label>
      <p>About the notes</p><label>Notes <input name="notes"></label>
      <p>About the tag</p><label>Tag <input name="tag"></label>
      <p>Thanks.</p></form>`,
    0,
  );
  expect(steps.steps).toEqual([
    { kind: "field", index: 0 },
    { kind: "field", index: 1 },
    { kind: "field", index: 2 },
  ]);
  expect(shown).toEqual([
    ["Intro", 0],
    ["Which lane?", 0],
    ["field lane", 0],
    ["About the notes", 1],
    ["field notes", 1],
    ["About the tag", 2],
    ["field tag", 2],
    ["Thanks.", 2],
  ]);
  expect(steps.sections.map((section) => [...section.shows])).toEqual([
    [0, 1, 2],
  ]);
});

test("asked past its first fields, a form hides them and their text goes on to the first field asked", () => {
  const { steps, shown } = layout(
    `<form><p>Intro</p><p>Which lane?</p>
      <label><input type="radio" name="lane" value="1"> Fast</label>
      <label><input type="radio" name="lane" value="2"> Safe</label>
      <p>About the notes</p><label>Notes <input name="notes"></label>
      <p>About the tag</p><label>Tag <input name="tag"></label></form>`,
    1,
  );
  expect(steps.fields).toEqual([undefined, 0, 1]);
  expect(shown).toEqual([
    ["Intro", 0],
    ["Which lane?", 0],
    ["field lane", undefined],
    ["About the notes", 0],
    ["field notes", 0],
    ["About the tag", 1],
    ["field tag", 1],
  ]);
});

test("an unnamed field is no step and owns no text: what comes before it waits for the next field asked", () => {
  const { steps, shown } = layout(
    `<form><p>Scratch</p><label>Scratch <input></label>
      <p>Your name</p><label>Name <input name="name"></label>
      <p>Your team</p><label>Team <input name="team"></label></form>`,
    0,
  );
  expect(steps.fields).toEqual([undefined, 0, 1]);
  expect(shown).toEqual([
    ["Scratch", 0],
    ["field -", undefined],
    ["Your name", 0],
    ["field name", 0],
    ["Your team", 1],
    ["field team", 1],
  ]);
});

test("text between a group's options stays with the group, unless a field asked sits among them", () => {
  const between = layout(
    `<form><p>Pick a size</p>
      <label><input type="radio" name="size" value="s"> Small</label>
      <p>Small fits one person.</p>
      <label><input type="radio" name="size" value="l"> Large</label>
      <p>About the colour</p><label>Colour <input name="colour"></label></form>`,
    0,
  );
  expect(between.shown).toEqual([
    ["Pick a size", 0],
    ["field size", 0],
    ["Small fits one person.", 0],
    ["About the colour", 1],
    ["field colour", 1],
  ]);

  const among = layout(
    `<form>
      <label><input type="radio" name="size" value="s"> Small</label>
      <label>Note <input name="note"></label>
      <p>About the large one</p>
      <label><input type="radio" name="size" value="l"> Large</label>
      <p>Last words</p><label>Colour <input name="colour"></label></form>`,
    0,
  );
  expect(among.shown).toEqual([
    ["field size", 0],
    ["field note", 1],
    ["About the large one", 2],
    ["Last words", 2],
    ["field colour", 2],
  ]);
});

test("a section's legend shows on every step with something of the section; a fieldset with none asked hands it on with its text", () => {
  const { shown } = layout(
    `<form><fieldset><legend>Done</legend><p>Old text</p>
        <label>Old <input name="old"></label></fieldset>
      <fieldset><legend>Rollout</legend><p>How fast?</p>
        <label><input type="radio" name="speed" value="slow"> Slow</label>
        <label><input type="radio" name="speed" value="fast"> Fast</label>
        <label>Percent <input name="percent"></label>
        <label>Contact <input name="contact"></label></fieldset>
      <label>After <input name="after"></label></form>`,
    1,
  );
  expect(shown).toEqual([
    ["title Done", [0]],
    ["Old text", 0],
    ["field old", undefined],
    ["title Rollout", [0, 1, 2]],
    ["How fast?", 0],
    ["field speed", 0],
    ["field percent", 1],
    ["field contact", 2],
    ["field after", 3],
  ]);
});

test("a form of cards: each named card from `start` is a step, an unnamed one none, and the form's text shows with the first card asked", () => {
  const deck = `<form><p>Triage these.</p>
    <booldeck><card name="slow"><p>Slow query?</p></card>
      <card><p>Just a note</p></card>
      <card name="badge"><p>Stale badge?</p></card>
      <card name="logo"><p>New logo?</p></card></booldeck>
    <p>Thanks.</p></form>`;
  const whole = layout(deck, 0);
  expect(whole.steps.steps).toEqual([
    { kind: "card", index: 0 },
    { kind: "card", index: 2 },
    { kind: "card", index: 3 },
  ]);
  expect(whole.steps.cards).toEqual([0, undefined, 1, 2]);
  expect(whole.shown).toEqual([
    ["Triage these.", 0],
    ["Thanks.", 0],
  ]);

  // Asked at the third card, the cards before it are no steps.
  const later = layout(deck, 2);
  expect(later.steps.cards).toEqual([undefined, undefined, 0, 1]);
  expect(later.shown).toEqual([
    ["Triage these.", 0],
    ["Thanks.", 0],
  ]);
});

test("fields then cards: the cards follow the fields; asked at a card, the fields hide and the text shows with that card", () => {
  const mixed = `<form><p>Which region?</p>
    <label><input type="radio" name="region" value="eu"> EU</label>
    <label><input type="radio" name="region" value="us"> US</label>
    <booldeck><card name="ship"><p>Ship it?</p></card>
      <card name="tag"><p>Tag it?</p></card></booldeck></form>`;
  const whole = layout(mixed, 0);
  expect(whole.steps.steps).toEqual([
    { kind: "field", index: 0 },
    { kind: "card", index: 0 },
    { kind: "card", index: 1 },
  ]);
  expect(whole.shown).toEqual([
    ["Which region?", 0],
    ["field region", 0],
  ]);

  const atCard = layout(mixed, 1);
  expect(atCard.steps.fields).toEqual([undefined]);
  expect(atCard.steps.cards).toEqual([0, 1]);
  expect(atCard.shown).toEqual([
    ["Which region?", 0],
    ["field region", undefined],
  ]);
});
