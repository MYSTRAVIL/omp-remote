import { expect, test } from "bun:test";
import {
  type ChoiceField,
  type FieldValue,
  type FormBlock,
  type FormField,
  type ParsedForm,
  type SwipeCard,
  type TextField,
  askedCount,
  asksField,
  cardLabels,
  cardQuestion,
  enabledOptions,
  fieldTitles,
  findQuestionField,
  formAnswers,
  initialValue,
  optionLabels,
  parseAskForm,
  validateField,
} from "../src/ask-form";
import type { InteractionQuestion } from "../src/frames";

function titles(form: ParsedForm): (string | undefined)[] {
  const byField = fieldTitles(form);
  return form.fields.map((field) => byField.get(field));
}

function choice(form: ParsedForm, name: string): ChoiceField {
  const field = form.fields.find((candidate) => candidate.name === name);
  if (field?.kind !== "choice") throw new Error(`no choice field ${name}`);
  return field;
}

function text(form: ParsedForm, name: string): TextField {
  const field = form.fields.find((candidate) => candidate.name === name);
  if (field?.kind !== "text") throw new Error(`no text field ${name}`);
  return field;
}

function picked(picks: number[], other = ""): FieldValue {
  return { kind: "choice", picks: new Set(picks), text: other };
}

const SECTIONS = `
<form>
  <p>Answer the questions below.</p>
  <fieldset>
    <legend>Section one</legend>
    <p>Which <b>colour</b> do you want?</p>
    <label><input type="radio" name="colour" value="red"> Red</label>
    <label><input type="radio" name="colour" value="blue" checked> Blue</label>
    <label><input type="radio" name="colour" value="green" disabled> Green</label>
  </fieldset>
  <p>Some text between the sections.</p>
  <fieldset>
    <legend>Pick your sizes</legend>
    <label><input type="checkbox" name="sizes" value="s" checked> Small</label>
    <label><input type="checkbox" name="sizes" value="m" checked disabled> Medium</label>
    <label><input type="checkbox" name="sizes" value="l"> Large</label>
    <fieldset>
      <legend>Extras</legend>
      <label><input type="checkbox" name="extras" value="gift"> Gift wrap</label>
      <label><input type="checkbox" name="extras" value="note"> Note</label>
    </fieldset>
  </fieldset>
</form>`;

test("fieldsets become sections and give omp's titles", () => {
  const form = parseAskForm(SECTIONS);
  const [colour, sizes, extras] = form.fields;
  expect(form.sections).toEqual([
    {
      title: [],
      blocks: [
        {
          kind: "text",
          spans: [{ text: "Answer the questions below." }],
          heading: false,
        },
      ],
      fieldset: false,
    },
    {
      title: [{ text: "Section one" }],
      blocks: [
        {
          kind: "text",
          spans: [
            { text: "Which " },
            { text: "colour", style: "strong" },
            { text: " do you want?" },
          ],
          heading: false,
        },
        { kind: "field", field: colour as FormField },
      ],
      fieldset: true,
    },
    {
      title: [],
      blocks: [
        {
          kind: "text",
          spans: [{ text: "Some text between the sections." }],
          heading: false,
        },
      ],
      fieldset: false,
    },
    {
      title: [{ text: "Pick your sizes" }],
      blocks: [
        { kind: "field", field: sizes as FormField },
        { kind: "text", spans: [{ text: "Extras" }], heading: true },
        { kind: "field", field: extras as FormField },
      ],
      fieldset: true,
    },
  ]);
  // The paragraph before a group titles it, not the legend; a group right at
  // a legend takes the legend; a nested legend is a heading block.
  expect(titles(form)).toEqual([
    "Which colour do you want?",
    "Pick your sizes",
    "Extras",
  ]);
  // A form without a `<booldeck>` has no cards.
  expect(form.cards).toEqual([]);
});

test("radio and checkbox groups keep preselection and disabled options", () => {
  const form = parseAskForm(SECTIONS);
  expect(choice(form, "colour")).toEqual({
    kind: "choice",
    name: "colour",
    multi: false,
    select: false,
    other: true,
    label: [],
    options: [
      {
        value: "red",
        label: [{ text: "Red" }],
        checked: false,
        disabled: false,
      },
      {
        value: "blue",
        label: [{ text: "Blue" }],
        checked: true,
        disabled: false,
      },
      {
        value: "green",
        label: [{ text: "Green" }],
        checked: false,
        disabled: true,
      },
    ],
    required: false,
  });
  const sizes = choice(form, "sizes");
  expect(sizes.multi).toBe(true);
  expect(enabledOptions(sizes)).toEqual([0, 2]);
  expect(optionLabels(sizes)).toEqual(["Small", "Large"]);
  expect(initialValue(choice(form, "colour"))).toEqual(picked([1]));
  // A checked but disabled box stays checked, but is never answered.
  expect(initialValue(sizes)).toEqual(picked([0, 1]));
});

test("a single choice starts from its last checked option", () => {
  const form = parseAskForm(`
    <input type="radio" name="r" value="a" checked>
    <input type="radio" name="r" value="b" checked>
    <input type="radio" name="r" value="c">`);
  expect(initialValue(choice(form, "r"))).toEqual(picked([1]));
});

test("omp offers Other unless a group already has one", () => {
  const form = parseAskForm(`
<form>
  <p>Fruit?</p>
  <label><input type="radio" name="fruit" value="apple"> Apple</label>
  <label><input type="radio" name="fruit" value="pear"> Pear</label>
  <p>Vegetable?</p>
  <label><input type="radio" name="veg" value="leek"> Leek</label>
  <label><input type="radio" name="veg" value="none"> Other (I'll say)</label>
  <p>Mood?</p>
  <label><input type="radio" name="mood" value="ok"> Fine</label>
  <label><input type="radio" name="mood" value="else"> Otherwise</label>
  <label><input type="checkbox" name="agree" value="yes"> I agree to the terms</label>
  <select name="pick"><option>A</option><option>B</option></select>
</form>`);
  expect(
    form.fields.map((field) => field.kind === "choice" && field.other),
  ).toEqual([true, false, true, false, false]);
  // A lone checkbox with no text before it is titled by its option.
  expect(titles(form)).toEqual([
    "Fruit?",
    "Vegetable?",
    "Mood?",
    "I agree to the terms",
    "pick",
  ]);
});

test("selects: single picks the first enabled option, multiple keeps selected", () => {
  const form = parseAskForm(`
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

test("text fields keep their defaults and constraints", () => {
  const form = parseAskForm(TEXT_FIELDS);
  expect(form.fields).toEqual([
    {
      kind: "text",
      name: "name",
      type: "text",
      multiline: false,
      label: [{ text: "Your name" }],
      value: "Ada",
      placeholder: "Full name",
      required: true,
      pattern: "[A-Z].*",
      minLength: 2,
      maxLength: 20,
      rows: 1,
    },
    {
      kind: "text",
      name: "age",
      type: "number",
      multiline: false,
      label: [{ text: "Age" }],
      value: "30",
      placeholder: "",
      required: false,
      min: 18,
      max: 99,
      rows: 1,
    },
    {
      kind: "text",
      name: "email_address",
      type: "email",
      multiline: false,
      label: [{ text: "email address" }],
      value: "",
      placeholder: "",
      required: false,
      rows: 1,
    },
    {
      kind: "text",
      name: "site",
      type: "url",
      multiline: false,
      label: [{ text: "Web site" }],
      value: "",
      placeholder: "",
      required: false,
      rows: 1,
    },
    {
      kind: "text",
      name: "notes",
      type: "textarea",
      multiline: true,
      label: [{ text: "notes" }],
      value: "First line\nSecond line",
      placeholder: "Anything else",
      required: false,
      maxLength: 50,
      rows: 6,
    },
  ]);
  expect(form.hidden).toEqual([["token", "abc"]]);
  expect(titles(form)).toEqual([
    "Your name",
    "Age",
    "email address",
    "Web site",
    "notes",
  ]);
  expect(initialValue(text(form, "name"))).toEqual({
    kind: "text",
    value: "Ada",
  });
});

test("validation gives omp's messages", () => {
  const form = parseAskForm(TEXT_FIELDS);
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

  const long = parseAskForm(
    `<input name="code" pattern="[a-z]{2}-[0-9]{4}-[a-z]{2}-[0-9]{4}-[a-z]{2}-[0-9]+">`,
  );
  // A pattern over 40 characters shows its first 39 and an ellipsis.
  expect(
    validateField(text(long, "code"), { kind: "text", value: "nope" }),
  ).toBe("Must match [a-z]{2}-[0-9]{4}-[a-z]{2}-[0-9]{4}-[a-…");

  const choices = parseAskForm(`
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

test("a table of controls labels each control by its cell or column", () => {
  const form = parseAskForm(`
<form>
  <p>Rate each part.</p>
  <table>
    <thead><tr><th>Part</th><th>Keep</th><th>Note</th></tr></thead>
    <tbody>
      <tr><td>Engine</td><td><input type="checkbox" name="keep" value="engine"></td><td><input type="text" name="engine_note"></td></tr>
      <tr><td>Wheels</td><td><label><input type="checkbox" name="keep" value="wheels"> keep wheels</label></td><td><input type="text" name="wheels_note"></td></tr>
    </tbody>
  </table>
</form>`);
  const keep = choice(form, "keep");
  expect(keep.options.map((option) => option.label)).toEqual([
    [{ text: "Keep" }],
    [{ text: "keep wheels" }],
  ]);
  expect(text(form, "engine_note").label).toEqual([{ text: "Note" }]);
  const blocks = form.sections[0]?.blocks ?? [];
  expect(blocks).toEqual([
    { kind: "text", spans: [{ text: "Rate each part." }], heading: false },
    { kind: "text", spans: [{ text: "Engine" }], heading: false },
    // The group's options run past the next row's text: `optionsEnd`.
    { kind: "field", field: keep, optionsEnd: 5 },
    { kind: "field", field: text(form, "engine_note") },
    { kind: "text", spans: [{ text: "Wheels" }], heading: false },
    { kind: "field", field: text(form, "wheels_note") },
  ]);
  expect(titles(form)).toEqual(["Engine", "Note", "Note"]);
});

test("content blocks: lists, tables, pre, images and svg", () => {
  const form = parseAskForm(`
<form>
  <h2>Plan</h2>
  <ul><li>one <code>x</code></li><li>two</li><li> </li></ul>
  <ol><li>first<li>second</ol>
  <table>
    <thead><tr><th>A</th><th>B</th></tr></thead>
    <tr><td>1</td><td>2</td></tr>
  </table>
  <pre>
  indented
    code
</pre>
  <img src=" pic.png " alt=" A picture ">
  <img alt="no source">
  <svg aria-label="Chart"><rect width="4" height="4"/></svg>
  <svg viewBox="0 0 1 1"><title> Flow
    diagram </title><path d="M0 0"/></svg>
  <p>Line one<br>line two</p>
  <hr>
  <details><summary>More</summary>Hidden <em>text</em></details>
  <ul><li><label><input type="checkbox" name="c" value="1"> One</label></li></ul>
</form>`);
  expect(form.sections[0]?.blocks).toEqual([
    { kind: "text", spans: [{ text: "Plan" }], heading: true },
    {
      kind: "list",
      items: [
        [{ text: "one " }, { text: "x", style: "code" }],
        [{ text: "two" }],
      ],
      ordered: false,
    },
    {
      kind: "list",
      items: [[{ text: "first" }], [{ text: "second" }]],
      ordered: true,
    },
    {
      kind: "table",
      rows: [
        [[{ text: "A" }], [{ text: "B" }]],
        [[{ text: "1" }], [{ text: "2" }]],
      ],
      headerRows: 1,
    },
    { kind: "pre", text: "  indented\n    code" },
    { kind: "image", src: "pic.png", alt: "A picture" },
    { kind: "svg", alt: "Chart" },
    { kind: "svg", alt: "Flow diagram" },
    { kind: "text", spans: [{ text: "Line one\nline two" }], heading: false },
    { kind: "text", spans: [{ text: "More" }], heading: true },
    {
      kind: "text",
      spans: [{ text: "Hidden " }, { text: "text", style: "em" }],
      heading: false,
    },
    // A list holding controls is read as content, not as a list block.
    { kind: "field", field: choice(form, "c") },
  ]);
});

test("the tree is omp's, not the browser's", () => {
  const form = parseAskForm(
    "<p>a &rarr; b &amp; c &AMP; d &hellip; &#x41;&#0;</p>" +
      "<pre>\n\ncode</pre>" +
      "<p>A<table><tr><td>x</td></tr></table>B</p>C" +
      "<textarea name=t><b>bold</b> &amp; more</textarea>",
  );
  expect(form.sections[0]?.blocks).toEqual([
    // omp decodes a short entity list; anything else stays literal.
    {
      kind: "text",
      spans: [{ text: "a &rarr; b & c & d … A\uFFFD" }],
      heading: false,
    },
    // omp keeps the newline after `<pre>` and drops one itself.
    { kind: "pre", text: "\ncode" },
    { kind: "text", spans: [{ text: "A" }], heading: false },
    { kind: "table", rows: [[[{ text: "x" }]]], headerRows: 0 },
    // `<table>` closes the `p`, so "B" and "C" are one run of text.
    { kind: "text", spans: [{ text: "BC" }], heading: false },
    { kind: "field", field: text(form, "t") },
  ]);
  // A textarea holds text only (omp 19.4+): tags in it stay text, entities decode.
  expect(text(form, "t").value).toBe("<b>bold</b> & more");
});

test("an html title is text only; an svg title holds elements", () => {
  // The form inside the title is its text, so the whole document is read.
  const form = parseAskForm(
    "<title><form><p>Inside</p></form></title><p>Outside</p>" +
      "<svg><title>A <b>bold</b> chart</title></svg>",
  );
  expect(form.sections[0]?.blocks).toEqual([
    { kind: "text", spans: [{ text: "Outside" }], heading: false },
    { kind: "svg", alt: "A bold chart" },
  ]);
});

test("a placeholder shows on one line", () => {
  const form = parseAskForm(`
<form>
  <textarea name="notes" placeholder="Line one
     line two&#10;three"></textarea>
  <input name="title" placeholder=" a\r\nb ">
</form>`);
  expect(text(form, "notes").placeholder).toBe("Line one line two three");
  expect(text(form, "title").placeholder).toBe(" a b ");
});

test("mark is a span style", () => {
  const form = parseAskForm("<p>Pick <mark>one</mark> of <b>these</b></p>");
  expect(form.sections[0]?.blocks).toEqual([
    {
      kind: "text",
      spans: [
        { text: "Pick " },
        { text: "one", style: "mark" },
        { text: " of " },
        { text: "these", style: "strong" },
      ],
      heading: false,
    },
  ]);
});

test("a mermaid pre is a diagram block of its source", () => {
  const form = parseAskForm(`
<form>
  <pre class="diagram Mermaid">graph TD
  A</pre>
  <pre><code class="language-mermaid">
sequenceDiagram
</code></pre>
  <pre class="mermaid-like">x</pre>
  <pre><code class="language-mermaid">a</code><code>b</code></pre>
</form>`);
  expect(form.sections[0]?.blocks).toEqual([
    { kind: "mermaid", source: "graph TD\n  A" },
    { kind: "mermaid", source: "sequenceDiagram" },
    // Only a lone `code` child names the language.
    { kind: "pre", text: "x" },
    { kind: "pre", text: "ab" },
  ]);
});

test("label[for] labels its control wherever it is; aria-label and title next", () => {
  const form = parseAskForm(`
<form>
  <input id="a" name="a">
  <p>Between</p>
  <label for="a">First label</label>
  <label for="a">Second label</label>
  <input id="b" name="b" title="By title">
  <label for="missing">Dangling</label>
</form>`);
  expect(text(form, "a").label).toEqual([{ text: "First label" }]);
  expect(text(form, "b").label).toEqual([{ text: "By title" }]);
  // Only the first `label[for]` of a control is taken; the rest stay text.
  expect(form.sections[0]?.blocks.map((block) => block.kind)).toEqual([
    "field",
    "text",
    "text",
    "field",
    "text",
  ]);
});

test("a label[for] around its own control labels it", () => {
  const form = parseAskForm(
    '<form><label for="a">Name <input id="a" name="a"></label></form>',
  );
  expect(text(form, "a").label).toEqual([{ text: "Name" }]);
});

test("option labels are made unique against omp's own entries", () => {
  const form = parseAskForm(`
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
  const form = parseAskForm(`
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
  const form = parseAskForm(ASKED);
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
  const form = parseAskForm(ASKED);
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

function card(form: ParsedForm, name: string): SwipeCard {
  const found = form.cards.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no card ${name}`);
  return found;
}

test("a booldeck's cards hold their content and their deck's or own labels", () => {
  const form = parseAskForm(DECK);
  // The text around a deck stays in its section; a card's controls are dropped.
  expect(form.sections).toEqual([
    {
      title: [],
      blocks: [
        {
          kind: "text",
          spans: [{ text: "Triage these findings." }],
          heading: false,
        },
        { kind: "text", spans: [{ text: "More below." }], heading: false },
      ],
      fieldset: false,
    },
  ]);
  expect(form.fields).toEqual([]);
  const para = (value: string, heading = false): FormBlock => ({
    kind: "text",
    spans: [{ text: value }],
    heading,
  });
  expect(form.cards).toEqual([
    {
      name: "n_plus_one",
      blocks: [
        {
          kind: "text",
          spans: [
            { text: "N+1 queries in " },
            { text: "/orders", style: "code" },
          ],
          heading: false,
        },
        { kind: "mermaid", source: "flowchart LR\n  A --> B" },
      ],
      yes: "Fix it",
      no: "Ignore",
    },
    {
      name: "stale_badge",
      blocks: [
        { kind: "image", src: "shots/badge.png", alt: "Badge after logout" },
        para("Badge count lags after logout"),
        // A card has no sections: its fieldset is a block, its legend a heading.
        para("Seen on", true),
        para("Android"),
      ],
      yes: "Fix it",
      no: "Keep",
    },
    {
      name: "logo",
      blocks: [{ kind: "svg", alt: "New  logo" }],
      yes: "Ship",
      no: "Ignore",
    },
    // A blank label falls back to the deck's.
    { name: "", blocks: [para("No name")], yes: "Fix it", no: "Ignore" },
    // A card inside a card is a card of the deck on its own.
    { name: "outer", blocks: [para("Outer")], yes: "Fix it", no: "Ignore" },
    { name: "inner", blocks: [para("Inner")], yes: "Fix it", no: "Ignore" },
    // Every deck adds to one list of cards; a deck without labels says Yes/No.
    { name: "last", blocks: [], yes: "Yes", no: "No" },
  ]);
  // omp's title: the first text block, else a picture's alt text, else the name.
  expect(form.cards.map(cardQuestion)).toEqual([
    "N+1 queries in /orders",
    "Badge count lags after logout",
    "New logo",
    "No name",
    "Outer",
    "Inner",
    "last",
  ]);
});

test("a card's two labels are made unique against Skip", () => {
  const form = parseAskForm(`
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
  const form = parseAskForm(DECK);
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
  const cards = parseAskForm(`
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
  const fields = parseAskForm(`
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
  const form = parseAskForm(MIXED);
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
  const form = parseAskForm(MIXED);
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
