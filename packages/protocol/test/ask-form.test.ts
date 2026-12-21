import { expect, test } from "bun:test";
import {
  type ChoiceField,
  type FieldValue,
  type FormField,
  type HtmlForm,
  type SwipeCard,
  type TextField,
  askedCount,
  asksField,
  cardLabels,
  deckProblems,
  fieldTitles,
  findQuestionField,
  formAnswers,
  initialValue,
  optionLabels,
  parseHtmlForm,
  splitRadioFieldsets,
  validateField,
} from "../src/ask-form";
import type { InteractionQuestion } from "../src/frames";

function titles(form: HtmlForm): (string | undefined)[] {
  const byField = fieldTitles(form);
  return form.fields.map((field) => byField.get(field));
}

function choice(form: HtmlForm, name: string): ChoiceField {
  const field = form.fields.find((candidate) => candidate.name === name);
  if (field?.kind !== "choice") throw new Error(`no choice field ${name}`);
  return field;
}

function text(form: HtmlForm, name: string): TextField {
  const field = form.fields.find((candidate) => candidate.name === name);
  if (field?.kind !== "text") throw new Error(`no text field ${name}`);
  return field;
}

function picked(picks: number[], other = ""): FieldValue {
  return { kind: "choice", picks: new Set(picks), text: other };
}

test("a single choice starts from its last checked option", () => {
  const form = parseHtmlForm(`
    <input type="radio" name="r" value="a" checked>
    <input type="radio" name="r" value="b" checked>
    <input type="radio" name="r" value="c">`);
  expect(initialValue(choice(form, "r"))).toEqual(picked([1]));
});

test("selects: single picks the first enabled option, multiple keeps selected", () => {
  const form = parseHtmlForm(`
<form>
  <label for="size">Size</label>
  <select id="size" name="size">
    <option disabled>Choose…</option>
    <option value="s">Small</option>
    <option>Large</option>
    <option value="xl"></option>
  </select>
  <label>Toppings <select name="top" multiple required>
    <option selected>Cheese</option>
    <option value="ham" selected>Ham</option>
    <option disabled>Pineapple</option>
  </select></label>
</form>`);
  const size = choice(form, "size");
  expect(size).toMatchObject({
    multi: false,
    select: true,
    other: false,
    label: [{ text: "Size" }],
    required: false,
  });
  expect(size.options).toEqual([
    {
      value: "Choose…",
      label: [{ text: "Choose…" }],
      checked: false,
      disabled: true,
    },
    { value: "s", label: [{ text: "Small" }], checked: true, disabled: false },
    {
      value: "Large",
      label: [{ text: "Large" }],
      checked: false,
      disabled: false,
    },
    { value: "xl", label: [{ text: "" }], checked: false, disabled: false },
  ]);
  // An option without text is labelled by its value.
  expect(optionLabels(size)).toEqual(["Small", "Large", "xl"]);
  expect(initialValue(size)).toEqual(picked([1]));
  const top = choice(form, "top");
  expect(top).toMatchObject({ multi: true, select: true, required: true });
  expect(initialValue(top)).toEqual(picked([0, 1]));
  expect(optionLabels(top)).toEqual(["Cheese", "Ham"]);
  expect(titles(form)).toEqual(["Size", "Toppings"]);
  // The `label[for]` is the select's label, not a text block of its own.
  expect(form.sections[0]?.blocks.map((block) => block.kind)).toEqual([
    "field",
    "field",
  ]);
});

const TEXT_FIELDS = `
<form>
  <label for="name">Your name</label>
  <input id="name" name="name" value="Ada" placeholder="Full name" required minlength="2" maxlength="20" pattern="[A-Z].*">
  <label>Age <input type="number" name="age" min="18" max="99" value="30"></label>
  <input type="email" name="email_address">
  <input type="url" name="site" aria-label="Web site">
  <textarea name="notes" rows="6" placeholder="Anything else" maxlength="50">
First line
Second line</textarea>
  <input type="hidden" name="token" value="abc">
  <input type="hidden" value="unnamed">
  <input type="submit" name="go" value="Send">
  <input type="file" name="upload">
</form>`;

test("validation gives omp's messages", () => {
  const form = parseHtmlForm(TEXT_FIELDS);
  const check = (name: string, value: string) =>
    validateField(text(form, name), { kind: "text", value });
  expect(check("name", "")).toBe("Required");
  expect(check("name", "  ")).toBe("Required");
  expect(check("name", "A")).toBe("Needs at least 2 characters");
  expect(check("name", "Abcdefghijklmnopqrstu")).toBe("At most 20 characters");
  expect(check("name", "ada")).toBe("Must match [A-Z].*");
  expect(check("name", "Ada")).toBeUndefined();
  // A single-line answer's line breaks become spaces before omp checks it.
  expect(check("name", "A\nb")).toBeUndefined();
  expect(check("age", "")).toBeUndefined();
  expect(check("age", "abc")).toBe("Enter a number");
  expect(check("age", "17")).toBe("Must be at least 18");
  expect(check("age", "100")).toBe("Must be at most 99");
  expect(check("age", " 42 ")).toBeUndefined();
  expect(check("email_address", "nope")).toBe("Enter an email address");
  expect(check("email_address", "a@b")).toBeUndefined();
  expect(check("site", "not a url")).toBe("Enter a full URL");
  expect(check("site", "https://example.com")).toBeUndefined();
  expect(check("notes", "x".repeat(51))).toBe("At most 50 characters");
  expect(check("notes", "a\nb")).toBeUndefined();

  const long = parseHtmlForm(
    `<input name="code" pattern="[a-z]{2}-[0-9]{4}-[a-z]{2}-[0-9]{4}-[a-z]{2}-[0-9]+">`,
  );
  // A pattern over 40 characters shows its first 39 and an ellipsis.
  expect(
    validateField(text(long, "code"), { kind: "text", value: "nope" }),
  ).toBe("Must match [a-z]{2}-[0-9]{4}-[a-z]{2}-[0-9]{4}-[a-…");

  const choices = parseHtmlForm(`
    <label><input type="radio" name="one" value="a" required> A</label>
    <label><input type="radio" name="one" value="b" disabled> B</label>
    <label><input type="checkbox" name="many" value="a" required> A</label>
    <label><input type="checkbox" name="many" value="b"> B</label>
    <label><input type="checkbox" name="lone" value="y" required> Yes</label>
    <select name="sel" required><option>A</option></select>
    <label><input type="radio" name="opt" value="a"> A</label>`);
  const one = choice(choices, "one");
  expect(validateField(one, picked([]))).toBe("Required");
  // A disabled pick is no answer; `Other` text is.
  expect(validateField(one, picked([1]))).toBe("Required");
  expect(validateField(one, picked([], "  "))).toBe("Required");
  expect(validateField(one, picked([], "mine"))).toBeUndefined();
  expect(validateField(one, picked([0]))).toBeUndefined();
  const many = choice(choices, "many");
  expect(validateField(many, picked([]))).toBe("Select at least one");
  expect(validateField(many, picked([1]))).toBeUndefined();
  // A lone checkbox is one yes/no, so it is "Required".
  expect(validateField(choice(choices, "lone"), picked([]))).toBe("Required");
  // A select has no `Other`: its text never counts.
  expect(validateField(choice(choices, "sel"), picked([], "x"))).toBe(
    "Required",
  );
  expect(validateField(choice(choices, "opt"), picked([]))).toBeUndefined();
});

test("option labels are made unique against omp's own entries", () => {
  const form = parseHtmlForm(`
<form>
  <p>Pick a step</p>
  <label><input type="radio" name="step" value="a"> Same</label>
  <label><input type="radio" name="step" value="b"> Same</label>
  <label><input type="radio" name="step" value="c"> Same (2)</label>
  <label><input type="radio" name="step" value="d"> Next →</label>
  <label><input type="radio" name="step" value="e" disabled> Skipped</label>
  <label><input type="radio" name="step" value="f"></label>
</form>`);
  expect(optionLabels(choice(form, "step"))).toEqual([
    "Same",
    "Same (2)",
    "Same (2) (2)",
    "Next → (2)",
    "f",
  ]);
});

test("omp asks named fields only, and a choice only with something to pick", () => {
  const form = parseHtmlForm(`
    <input type="text">
    <input type="checkbox" name="dis" value="x" disabled>
    <input type="checkbox" name="dis" value="y" disabled>
    <select name="none"><option disabled>a</option></select>
    <input type="text" name="ok">`);
  expect(form.fields.map(asksField)).toEqual([false, true, false, true]);
  // Two disabled boxes still leave omp's `Other`.
  expect(optionLabels(choice(form, "dis"))).toEqual([]);
});

const ASKED = `
<form>
  <p>Which colour?</p>
  <label><input type="radio" name="colour" value="r"> Red</label>
  <label><input type="radio" name="colour" value="g"> Green</label>
  <label>Name <input name="name"></label>
  <label>Ignored <input></label>
  <p>Which colour?</p>
  <label><input type="checkbox" name="more" value="r"> Red</label>
  <label><input type="checkbox" name="more" value="b" disabled> Brown</label>
  <label><input type="checkbox" name="more" value="u"> Blue</label>
  <select name="kind"><option>Big</option><option>Small</option></select>
</form>`;

function question(title: string, labels?: string[]): InteractionQuestion {
  return labels === undefined
    ? { question: title }
    : { question: title, options: labels.map((label) => ({ label })) };
}

test("findQuestionField matches omp's title and option labels", () => {
  const form = parseHtmlForm(ASKED);
  const other = "Other (type your own)";
  const next = "Next →";
  expect(
    findQuestionField(form, question("Which colour?", ["Red", "Green", other])),
  ).toBe(0);
  expect(
    findQuestionField(
      form,
      question("Which colour?", ["Red", "Green", other, "Chat about this"]),
    ),
  ).toBe(0);
  expect(
    findQuestionField(
      form,
      question("Which colour?", ["Red", "Blue", other, next]),
    ),
  ).toBe(3);
  expect(
    findQuestionField(form, question("Which colour?", ["Red", "Blue"])),
  ).toBe(3);
  expect(findQuestionField(form, question("Name"))).toBe(1);
  expect(findQuestionField(form, question("kind", ["Big", "Small"]))).toBe(4);
  // An editor never matches a choice, nor a select a text field.
  expect(findQuestionField(form, question("Which colour?"))).toBeUndefined();
  expect(findQuestionField(form, question("Name", ["Name"]))).toBeUndefined();
  // Labels must match in full, followed only by omp's own entries.
  expect(
    findQuestionField(form, question("Which colour?", ["Red", other])),
  ).toBeUndefined();
  expect(
    findQuestionField(
      form,
      question("Which colour?", ["Red", "Green", "Pink"]),
    ),
  ).toBeUndefined();
  // An unnamed field is never asked.
  expect(findQuestionField(form, question("Ignored"))).toBeUndefined();
});

test("formAnswers answers every asked field from the current one on", () => {
  const form = parseHtmlForm(ASKED);
  const [colour, name, , more, kind] = form.fields;
  if (!colour || !name || !more || !kind) throw new Error("fields missing");
  const values = new Map<FormField, FieldValue>([
    [colour, picked([1])],
    [name, { kind: "text", value: "Ada" }],
    // Brown is disabled: picks index the enabled labels, Brown dropped.
    [more, picked([0, 1, 2], "  purple  ")],
    [kind, picked([1], "ignored: a select has no Other")],
  ]);
  expect(formAnswers(form, 0, values, new Map())).toEqual([
    {
      kind: "choice",
      title: "Which colour?",
      options: ["Red", "Green"],
      multi: false,
      picks: [1],
    },
    { kind: "text", title: "Name", value: "Ada" },
    {
      kind: "choice",
      title: "Which colour?",
      options: ["Red", "Blue"],
      multi: true,
      picks: [0, 1],
      text: "purple",
    },
    {
      kind: "choice",
      title: "kind",
      options: ["Big", "Small"],
      multi: false,
      picks: [1],
    },
  ]);
  // A field with no value answers its starting value.
  expect(formAnswers(form, 1, new Map(), new Map())).toEqual([
    { kind: "text", title: "Name", value: "" },
    {
      kind: "choice",
      title: "Which colour?",
      options: ["Red", "Blue"],
      multi: true,
      picks: [],
    },
    {
      kind: "choice",
      title: "kind",
      options: ["Big", "Small"],
      multi: false,
      picks: [0],
    },
  ]);
});

const DECK = `
<form>
  <p>Triage these findings.</p>
  <booldeck yes=" Fix  it " no="Ignore">
    <p>Text outside a card is dropped.</p>
    <card name="n_plus_one">
      <p>N+1 queries in <code>/orders</code></p>
      <pre class="mermaid">
flowchart LR
  A --> B
</pre>
      <label>Note <input name="note"></label>
    </card>
    <card name="stale_badge" no="Keep">
      <img src="shots/badge.png" alt="Badge after logout">
      <p>Badge count lags after logout</p>
      <fieldset><legend>Seen on</legend>Android</fieldset>
    </card>
    <card name="logo" yes="Ship"><svg aria-label="New  logo"><rect/></svg></card>
    <card yes="  "><p>No name</p></card>
    <card name="outer"><p>Outer</p><card name="inner"><p>Inner</p></card></card>
  </booldeck>
  <p>More below.</p>
  <booldeck><card name="last"></card></booldeck>
</form>`;

function card(form: HtmlForm, name: string): SwipeCard {
  const found = form.cards.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no card ${name}`);
  return found;
}

test("a card's two labels are made unique against Skip", () => {
  const form = parseHtmlForm(`
    <booldeck yes="Skip" no="Skip"><card name="a"><p>A</p></card></booldeck>
    <booldeck yes="OK" no="OK"><card name="b"><p>B</p></card></booldeck>
    <booldeck yes="Go"><card name="c"><p>C</p></card></booldeck>`);
  expect(form.cards.map(cardLabels)).toEqual([
    ["Skip (2)", "Skip (3)"],
    ["OK", "OK (2)"],
    ["Go", "No"],
  ]);
});

test("findQuestionField matches a named card by its title, its two labels and Skip", () => {
  const form = parseHtmlForm(DECK);
  expect(
    findQuestionField(
      form,
      question("N+1 queries in /orders", ["Fix it", "Ignore", "Skip"]),
    ),
  ).toBe(0);
  expect(
    findQuestionField(
      form,
      question("Badge count lags after logout", ["Fix it", "Keep", "Skip"]),
    ),
  ).toBe(1);
  expect(findQuestionField(form, question("last", ["Yes", "No", "Skip"]))).toBe(
    6,
  );
  // omp never asks an unnamed card.
  expect(
    findQuestionField(form, question("No name", ["Fix it", "Ignore", "Skip"])),
  ).toBeUndefined();
  // The labels must be exactly the two sides and Skip.
  for (const labels of [
    ["Fix it", "Ignore"],
    ["Fix it", "Ignore", "Skip", "Other (type your own)"],
    ["Ignore", "Fix it", "Skip"],
  ])
    expect(
      findQuestionField(form, question("N+1 queries in /orders", labels)),
    ).toBeUndefined();
  expect(
    findQuestionField(form, question("N+1 queries in /orders")),
  ).toBeUndefined();
});

test("findQuestionField gives no position when several fields or cards match the question", () => {
  const cards = parseHtmlForm(`
<form>
  <booldeck>
    <card name="a"><p>Use this one?</p></card>
    <card name="b"><p>Use this one?</p></card>
    <card name="c"><p>Keep it?</p></card>
  </booldeck>
</form>`);
  const yesNoSkip = ["Yes", "No", "Skip"];
  expect(
    findQuestionField(cards, question("Use this one?", yesNoSkip)),
  ).toBeUndefined();
  expect(findQuestionField(cards, question("Keep it?", yesNoSkip))).toBe(2);
  const fields = parseHtmlForm(`
<form>
  <label>Name <input name="a"></label>
  <label>Name <input name="b"></label>
  <label>Age <input name="c"></label>
</form>`);
  expect(findQuestionField(fields, question("Name"))).toBeUndefined();
  expect(findQuestionField(fields, question("Age"))).toBe(2);
});

const MIXED = `
<form>
  <p>Which colour?</p>
  <label><input type="radio" name="colour" value="r"> Red</label>
  <label><input type="radio" name="colour" value="g"> Green</label>
  <label>Name <input name="name"></label>
  <booldeck>
    <card name="ship"><p>Ship it?</p></card>
    <card><p>Unnamed</p></card>
    <card name="notes" yes="Skip"><p>Add notes?</p></card>
  </booldeck>
</form>`;

test("omp asks a form's fields, then its named cards: positions run on past the fields", () => {
  const form = parseHtmlForm(MIXED);
  expect(findQuestionField(form, question("Name"))).toBe(1);
  expect(
    findQuestionField(form, question("Ship it?", ["Yes", "No", "Skip"])),
  ).toBe(2);
  expect(
    findQuestionField(form, question("Add notes?", ["Skip (2)", "No", "Skip"])),
  ).toBe(4);
  expect([0, 1, 2, 3, 4, 5].map((from) => askedCount(form, from))).toEqual([
    4, 3, 2, 1, 1, 0,
  ]);
});

test("formAnswers answers the named cards after the fields, each by its labels and verdict", () => {
  const form = parseHtmlForm(MIXED);
  const [colour, name] = form.fields;
  if (!colour || !name) throw new Error("fields missing");
  const ship = card(form, "ship");
  const notes = card(form, "notes");
  const values = new Map<FormField, FieldValue>([
    [colour, picked([1])],
    [name, { kind: "text", value: "Ada" }],
  ]);
  // Skipped cards have no verdict; an unnamed card is never answered.
  expect(formAnswers(form, 0, values, new Map([[ship, true]]))).toEqual([
    {
      kind: "choice",
      title: "Which colour?",
      options: ["Red", "Green"],
      multi: false,
      picks: [1],
    },
    { kind: "text", title: "Name", value: "Ada" },
    { kind: "card", title: "Ship it?", yes: "Yes", no: "No", verdict: true },
    { kind: "card", title: "Add notes?", yes: "Skip (2)", no: "No" },
  ]);
  // From a card on, only the cards from there go.
  expect(
    formAnswers(
      form,
      4,
      values,
      new Map([
        [ship, true],
        [notes, false],
      ]),
    ),
  ).toEqual([
    {
      kind: "card",
      title: "Add notes?",
      yes: "Skip (2)",
      no: "No",
      verdict: false,
    },
  ]);
});

test("splitRadioFieldsets finds fieldsets whose radios each have their own name", () => {
  const form = parseHtmlForm(`<form>
    <fieldset><legend>Store</legend>
      <label><input type="radio" name="sqlite" value="1"> SQLite</label>
      <label><input type="radio" name="redis" value="1"> Redis</label>
    </fieldset>
    <fieldset>
      <label><input type="radio" name="x" value="1"> X</label>
      <label><input type="radio" name="y" value="1"> Y</label>
    </fieldset>
    <fieldset><legend>Fine</legend>
      <label><input type="radio" name="ok" value="1"> 1</label>
      <label><input type="radio" name="ok" value="2"> 2</label>
    </fieldset>
  </form>`);
  expect(splitRadioFieldsets(form)).toEqual([
    { legend: "Store", names: ["sqlite", "redis"] },
    { legend: "", names: ["x", "y"] },
  ]);
});

test("deckProblems names controls beside a deck, unnamed cards and shared names", () => {
  const form = parseHtmlForm(`<form><input name="extra"><booldeck>
    <card><p>Unnamed one</p></card>
    <card></card>
    <card name="d"><p>A</p></card>
    <card name="d"><p>B</p></card>
  </booldeck></form>`);
  expect(deckProblems(form)).toEqual({
    fields: ["extra"],
    unnamed: ["Unnamed one", "card 2"],
    duplicates: ["d"],
  });
  expect(
    deckProblems(
      parseHtmlForm(
        '<form><booldeck><card name="a"><p>A</p></card></booldeck></form>',
      ),
    ),
  ).toBeUndefined();
  expect(
    deckProblems(parseHtmlForm('<form><input name="a"></form>')),
  ).toBeUndefined();
});
