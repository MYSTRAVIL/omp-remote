import { expect, test } from "bun:test";
import {
  type ChoiceField,
  type FormField,
  type ParsedForm,
  type TextField,
  askAnswers,
  blockText,
  cardContext,
  choiceValue,
  deckProblems,
  defaultFormData,
  fieldContexts,
  fieldError,
  formContext,
  isArrayChoice,
  parseAskForm,
  splitRadioFieldsets,
  textValue,
} from "../src/ask-form";

function field(form: ParsedForm, name: string): FormField {
  const found = form.fields.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no field ${name}`);
  return found;
}

function choice(form: ParsedForm, name: string): ChoiceField {
  const found = field(form, name);
  if (found.kind !== "choice") throw new Error(`no choice field ${name}`);
  return found;
}

function text(form: ParsedForm, name: string): TextField {
  const found = field(form, name);
  if (found.kind !== "text") throw new Error(`no text field ${name}`);
  return found;
}

const DEFAULTS = parseAskForm(`<form>
  <input type="hidden" name="token" value="t1">
  <fieldset><legend>Store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite</label>
    <label><input type="radio" name="store" value="redis" checked> Redis</label>
  </fieldset>
  <label><input type="checkbox" name="tags" value="a" checked> A</label>
  <label><input type="checkbox" name="tags" value="b" disabled checked> B</label>
  <label><input type="checkbox" name="tags" value="c"> C</label>
  <label><input type="checkbox" name="agree" value="yes"> I agree</label>
  <label>Region <select name="region"><option value="eu">Europe</option><option value="us">US</option></select></label>
  <label>Days <input type="number" name="days" value="30"></label>
  <label>Note <input name="__proto__" value="x"></label>
</form>`);

test("defaultFormData submits what the form holds untouched, as omp does", () => {
  // Hidden inputs first; a single choice gives its first checked value, a
  // group the enabled checked ones; an unchecked lone checkbox is left out;
  // a number field gives a number; `__proto__` is an ordinary key.
  expect(JSON.stringify(defaultFormData(DEFAULTS))).toBe(
    '{"token":"t1","store":"sqlite","tags":["a"],"region":"eu","days":30,"__proto__":"x"}',
  );
});

test("choiceValue and textValue give omp's submitted values", () => {
  const store = choice(DEFAULTS, "store");
  const tags = choice(DEFAULTS, "tags");
  const agree = choice(DEFAULTS, "agree");
  const region = choice(DEFAULTS, "region");
  expect(choiceValue(store, new Set([1]))).toBe("redis");
  expect(choiceValue(store, new Set([0]), "  mine ")).toBe("mine");
  expect(choiceValue(store, new Set([0]), "   ")).toBe("sqlite");
  expect(choiceValue(tags, new Set([0, 1, 2]), "d")).toEqual(["a", "c", "d"]);
  expect(isArrayChoice(agree)).toBe(false);
  expect(choiceValue(agree, new Set([0]))).toBe("yes");
  // A select offers no Other: typed text is no answer.
  expect(choiceValue(region, new Set(), "typed")).toBeUndefined();
  const days = text(DEFAULTS, "days");
  expect(textValue(days, " 12 ")).toBe(12);
  expect(textValue(days, "abc")).toBe("abc");
  expect(textValue(days, "")).toBe("");
});

test("fieldError gives omp's messages for submitted values", () => {
  const form = parseAskForm(`<form>
    <label>Age <input type="number" name="age" min="18" max="99" required></label>
    <label>Code <input name="code" pattern="[A-Z]{3}"></label>
    <label>Mail <input type="email" name="mail"></label>
    <fieldset><legend>Tags</legend>
      <label><input type="checkbox" name="tags" value="a" required> A</label>
      <label><input type="checkbox" name="tags" value="b"> B</label>
    </fieldset>
    <fieldset><legend>Pick</legend>
      <label><input type="radio" name="pick" value="a" required> A</label>
      <label><input type="radio" name="pick" value="b"> B</label>
    </fieldset>
  </form>`);
  const age = field(form, "age");
  expect(fieldError(age, undefined)).toBe("Required");
  expect(fieldError(age, 12)).toBe("Must be at least 18");
  expect(fieldError(age, 100)).toBe("Must be at most 99");
  expect(fieldError(age, "abc")).toBe("Enter a number");
  expect(fieldError(age, 30)).toBeUndefined();
  const code = field(form, "code");
  expect(fieldError(code, "ab")).toBe("Must match [A-Z]{3}");
  expect(fieldError(code, "ABC")).toBeUndefined();
  expect(fieldError(code, "")).toBeUndefined();
  expect(fieldError(field(form, "mail"), "x")).toBe("Enter an email address");
  expect(fieldError(field(form, "tags"), [])).toBe("Select at least one");
  expect(fieldError(field(form, "pick"), undefined)).toBe("Required");
});

const DEPLOY = parseAskForm(`<form>
  <h2>Deploy</h2>
  <p>Pick a target.</p>
  <fieldset>
    <legend>Target</legend>
    <label><input type="radio" name="target" value="prod"> Production</label>
    <p>Production needs approval.</p>
    <label><input type="radio" name="target" value="staging"> Staging</label>
  </fieldset>
  <p>Which region?</p>
  <label><input type="radio" name="region" value="eu"> EU</label>
  <label><input type="radio" name="region" value="us"> US</label>
  <ul><li>Mornings are quiet</li><li>Fridays are frozen</li></ul>
</form>`);

test("fieldContexts gives each field the text before it, between its options and, last, after it", () => {
  const contexts = fieldContexts(DEPLOY);
  expect(contexts.get(field(DEPLOY, "target"))).toBe(
    "Deploy\n\nPick a target.\n\nProduction needs approval.",
  );
  // "Which region?" is the group's question, so it is not its context too.
  expect(contexts.get(field(DEPLOY, "region"))).toBe(
    "- Mornings are quiet\n- Fridays are frozen",
  );
});

test("formContext is the form's text without the fields' questions", () => {
  expect(formContext(DEPLOY)).toEqual([
    "Deploy",
    "Pick a target.",
    "Production needs approval.",
    "- Mornings are quiet\n- Fridays are frozen",
  ]);
});

test("blockText numbers an ordered list and joins table cells", () => {
  const form = parseAskForm(
    "<form><ol><li>x</li><li>y</li></ol><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></form>",
  );
  expect(
    form.sections.flatMap((section) => section.blocks.map(blockText)),
  ).toEqual(["1. x\n2. y", "A | B\n1 | 2"]);
});

test("askAnswers shows option values as labels and the rest as Other", () => {
  const form = parseAskForm(`<form>
    <fieldset><legend>Store</legend>
      <label><input type="radio" name="store" value="sqlite"> SQLite <b>file</b></label>
      <label><input type="radio" name="store" value="redis"> Redis</label>
    </fieldset>
    <fieldset><legend>Tags</legend>
      <label><input type="checkbox" name="tags" value="a"> Alpha</label>
      <label><input type="checkbox" name="tags" value="b"> Beta</label>
    </fieldset>
    <label>Region <select name="region"><option value="eu">Europe</option></select></label>
    <label>Days <input type="number" name="days"></label>
    <label>Unset <input name="unset"></label>
  </form>`);
  expect(
    askAnswers(form, {
      store: "pg",
      tags: ["b", "zz"],
      region: "mars",
      days: 7,
    }),
  ).toEqual([
    { name: "store", question: "Store", answer: "Other: pg" },
    { name: "tags", question: "Tags", answer: "Beta, Other: zz" },
    { name: "region", question: "Region", answer: "mars" },
    { name: "days", question: "Days", answer: "7" },
    { name: "unset", question: "Unset", answer: "" },
  ]);
  expect(askAnswers(form, { store: "sqlite" })[0]?.answer).toBe("SQLite file");
});

test("askAnswers answers cards by their sides, a skipped card with nothing", () => {
  const form = parseAskForm(`<form><booldeck yes="Fix" no="Ignore">
    <card name="one"><p>First  finding</p><p>More</p><ul><li>x</li></ul></card>
    <card name="two"><img src="x.png" alt="Second finding"></card>
    <card name="three"></card>
  </booldeck></form>`);
  expect(askAnswers(form, { one: true, two: false })).toEqual([
    { name: "one", question: "First finding", answer: "Fix" },
    { name: "two", question: "Second finding", answer: "Ignore" },
    { name: "three", question: "three", answer: "" },
  ]);
  expect(form.cards.map(cardContext)).toEqual(["More\n\n- x", "", ""]);
});

test("splitRadioFieldsets finds fieldsets whose radios each have their own name", () => {
  const form = parseAskForm(`<form>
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
  const form = parseAskForm(`<form><input name="extra"><booldeck>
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
      parseAskForm(
        '<form><booldeck><card name="a"><p>A</p></card></booldeck></form>',
      ),
    ),
  ).toBeUndefined();
  expect(deckProblems(DEPLOY)).toBeUndefined();
});
