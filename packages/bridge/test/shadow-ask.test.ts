import { expect, test } from "bun:test";
import type {
  InteractionPayload,
  InteractionResponse,
} from "@omp-remote/protocol";
import {
  type FieldValue,
  type FormField,
  type SwipeCard,
  findQuestionField,
  formAnswers,
  parseHtmlForm,
} from "@omp-remote/protocol/ask-form";
import { type AskRaiser, shadowAsk } from "../src/shadow-ask";

/** A fake phone: answers each raise with the next preset reply; once they run
 *  out, never (until aborted). Keeps the `controlError` messages it is sent. */
class Phone implements AskRaiser {
  readonly raised: { id: string; payload: InteractionPayload }[] = [];
  readonly errors: string[] = [];
  aborted = false;
  readonly #replies: InteractionResponse[];
  readonly #waiting = new Map<number, () => void>();

  constructor(...replies: InteractionResponse[]) {
    this.#replies = replies;
  }

  raiseInteraction(
    id: string,
    payload: InteractionPayload,
    signal?: AbortSignal,
  ): Promise<InteractionResponse | undefined> {
    this.raised.push({ id, payload });
    this.#waiting.get(this.raised.length)?.();
    const reply = this.#replies.shift();
    if (reply) return Promise.resolve(reply);
    const { promise, resolve } = Promise.withResolvers<
      InteractionResponse | undefined
    >();
    signal?.addEventListener(
      "abort",
      () => {
        this.aborted = true;
        resolve(undefined);
      },
      { once: true },
    );
    return promise;
  }

  emitControlFailed(action: "interactionReply", message: string): void {
    expect(action).toBe("interactionReply");
    this.errors.push(message);
  }

  /** Resolves once the phone has been asked `count` times. */
  raisedTimes(count: number): Promise<void> {
    if (this.raised.length >= count) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#waiting.set(count, resolve);
    return promise;
  }
}

const STORE_FORM = `<form>
  <p>Sessions live in memory and are lost on restart.</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite"> SQLite</label>
    <label><input type="radio" name="store" value="redis" checked> Redis</label>
  </fieldset>
  <fieldset>
    <legend>Features</legend>
    <label><input type="checkbox" name="features" value="cache" checked> Cache</label>
    <label><input type="checkbox" name="features" value="metrics"> Metrics</label>
    <label><input type="checkbox" name="features" value="audit" checked> Audit</label>
  </fieldset>
  <label>Region <select name="region"><option value="eu">Europe</option><option value="us">United States</option></select></label>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
</form>`;

const DECK_FORM = `<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one"><p>N+1 queries in /orders</p><p>Seen on every page load.</p></card>
    <card name="stale_badge"><p>Badge count lags after logout</p></card>
  </booldeck>
</form>`;

/** The interaction payload the phone was first asked with. */
function asked(phone: Phone): Extract<InteractionPayload, { kind: "ask" }> {
  const payload = phone.raised[0]?.payload;
  if (payload?.kind !== "ask") throw new Error("the phone was not asked");
  return payload;
}

function named(fields: readonly FormField[], name: string): FormField {
  const field = fields.find((candidate) => candidate.name === name);
  if (!field) throw new Error(`no field ${name}`);
  return field;
}

test("a form raises one question per field with omp's titles, context and options", async () => {
  const phone = new Phone();
  const controller = new AbortController();
  const pending = shadowAsk({
    cwd: ".",
    id: "ask-1",
    toolCallId: "call-7",
    params: { html: STORE_FORM },
    raiser: phone,
    signal: controller.signal,
  });
  const payload = asked(phone);
  expect(phone.raised[0]?.id).toBe("ask-1");
  expect(payload.form).toEqual({ id: "call-7", html: STORE_FORM });
  expect(payload.questions).toEqual([
    {
      question: "Session store",
      context: "Sessions live in memory and are lost on restart.",
      options: [{ label: "SQLite" }, { label: "Redis" }],
      recommended: 1,
    },
    {
      question: "Features",
      options: [{ label: "Cache" }, { label: "Metrics" }, { label: "Audit" }],
      multi: true,
      checked: [0, 2],
    },
    {
      question: "Region",
      options: [{ label: "Europe" }, { label: "United States" }],
      recommended: 0,
      optionsOnly: true,
    },
    { question: "Session lifetime (days)" },
  ]);
  // The phone finds the form's first question, so it shows the whole form.
  const first = payload.questions[0];
  expect(first && findQuestionField(parseHtmlForm(STORE_FORM), first)).toBe(0);
  controller.abort();
  await expect(pending).rejects.toThrow(/aborted/);
});

test("a deck raises one question per named card: the form's text, then its sides and Skip", async () => {
  const phone = new Phone();
  const controller = new AbortController();
  const pending = shadowAsk({
    cwd: ".",
    id: "ask-2",
    toolCallId: "call-8",
    params: { html: DECK_FORM },
    raiser: phone,
    signal: controller.signal,
  });
  const sides = [{ label: "Fix" }, { label: "Ignore" }, { label: "Skip" }];
  const payload = asked(phone);
  expect(payload.questions).toEqual([
    {
      question: "N+1 queries in /orders",
      context: "Which findings should I fix?\n\nSeen on every page load.",
      options: sides,
      optionsOnly: true,
    },
    {
      question: "Badge count lags after logout",
      options: sides,
      optionsOnly: true,
    },
  ]);
  const first = payload.questions[0];
  expect(first && findQuestionField(parseHtmlForm(DECK_FORM), first)).toBe(0);
  controller.abort();
  await expect(pending).rejects.toThrow(/aborted/);
});

test("a legacy questions list asks the phone as omp's rebuilt form", async () => {
  const phone = new Phone();
  const controller = new AbortController();
  const pending = shadowAsk({
    cwd: ".",
    id: "ask-3",
    toolCallId: "call-9",
    params: {
      questions: [
        { question: "Pick one", options: ["A", "B"], recommended: 1 },
      ],
    },
    raiser: phone,
    signal: controller.signal,
  });
  expect(asked(phone).questions).toEqual([
    {
      question: "Pick one",
      options: [{ label: "A" }, { label: "B" }],
      recommended: 1,
    },
  ]);
  controller.abort();
  await expect(pending).rejects.toThrow(/aborted/);
});

test("a whole-form reply becomes omp's form data and answers", async () => {
  const form = parseHtmlForm(STORE_FORM);
  const values = new Map<FormField, FieldValue>([
    [
      named(form.fields, "store"),
      { kind: "choice", picks: new Set([0]), text: "" },
    ],
    [
      named(form.fields, "features"),
      { kind: "choice", picks: new Set([1]), text: " tracing " },
    ],
    [
      named(form.fields, "region"),
      { kind: "choice", picks: new Set([1]), text: "" },
    ],
    [named(form.fields, "ttl_days"), { kind: "text", value: "45" }],
  ]);
  const phone = new Phone({
    kind: "form",
    fields: formAnswers(form, 0, values, new Map()),
  });
  const result = await shadowAsk({
    cwd: ".",
    id: "ask-4",
    toolCallId: "call-10",
    params: { html: STORE_FORM },
    raiser: phone,
  });
  expect(result).toEqual({
    content: [
      {
        type: "text",
        text: `User answers:\n${JSON.stringify(
          {
            store: "sqlite",
            features: ["metrics", "tracing"],
            region: "us",
            ttl_days: 45,
          },
          null,
          2,
        )}`,
      },
    ],
    details: {
      answers: [
        { name: "store", question: "Session store", answer: "SQLite" },
        {
          name: "features",
          question: "Features",
          answer: "Metrics, Other: tracing",
        },
        { name: "region", question: "Region", answer: "United States" },
        {
          name: "ttl_days",
          question: "Session lifetime (days)",
          answer: "45",
        },
      ],
    },
  });
  expect(phone.errors).toEqual([]);
});

test("a question-by-question reply becomes omp's form data and answers", async () => {
  const phone = new Phone({
    kind: "ask",
    answers: ["Redis", "Cache, Metrics, my own", "Europe", "7"],
  });
  const result = await shadowAsk({
    cwd: ".",
    id: "ask-5",
    toolCallId: "call-11",
    params: { html: STORE_FORM },
    raiser: phone,
  });
  expect(result).toEqual({
    content: [
      {
        type: "text",
        text: `User answers:\n${JSON.stringify(
          {
            store: "redis",
            features: ["cache", "metrics", "my own"],
            region: "eu",
            ttl_days: 7,
          },
          null,
          2,
        )}`,
      },
    ],
    details: {
      answers: [
        { name: "store", question: "Session store", answer: "Redis" },
        {
          name: "features",
          question: "Features",
          answer: "Cache, Metrics, Other: my own",
        },
        { name: "region", question: "Region", answer: "Europe" },
        { name: "ttl_days", question: "Session lifetime (days)", answer: "7" },
      ],
    },
  });
});

test("cards answer with their side's verdict, a skipped card with nothing", async () => {
  const form = parseHtmlForm(DECK_FORM);
  const [, stale] = form.cards;
  const verdicts = new Map<SwipeCard, boolean>(stale ? [[stale, false]] : []);
  const byForm = await shadowAsk({
    cwd: ".",
    id: "ask-6",
    toolCallId: "call-12",
    params: { html: DECK_FORM },
    raiser: new Phone({
      kind: "form",
      fields: formAnswers(form, 0, new Map(), verdicts),
    }),
  });
  const byQuestion = await shadowAsk({
    cwd: ".",
    id: "ask-7",
    toolCallId: "call-13",
    params: { html: DECK_FORM },
    raiser: new Phone({ kind: "ask", answers: ["Skip", "Ignore"] }),
  });
  const expected = {
    content: [
      {
        type: "text",
        text: `User answers:\n${JSON.stringify({ stale_badge: false }, null, 2)}`,
      },
    ],
    details: {
      answers: [
        {
          name: "n_plus_one",
          question: "N+1 queries in /orders",
          answer: "",
        },
        {
          name: "stale_badge",
          question: "Badge count lags after logout",
          answer: "Ignore",
        },
      ],
    },
  };
  expect(byForm).toEqual(expected);
  expect(byQuestion).toEqual(expected);
});

test("typed text on a select is not sent: the phone is told why and asked again", async () => {
  const phone = new Phone(
    { kind: "ask", answers: ["Redis", "Cache", "Mars", "7"] },
    { kind: "ask", answers: ["Redis", "Cache", "United States", "7"] },
  );
  const result = await shadowAsk<never>({
    cwd: ".",
    id: "ask-8",
    toolCallId: "call-14",
    params: { html: STORE_FORM },
    raiser: phone,
  });
  expect(phone.errors).toEqual([
    'Your answer to "Region" didn\'t fit: pick one of its options.',
  ]);
  expect(phone.raised.map((raise) => raise.id)).toEqual(["ask-8", "ask-8"]);
  expect(phone.raised[1]?.payload).toEqual(phone.raised[0]?.payload);
  expect(result.content[0]?.text).toContain('"region": "us"');
});

test("a broken field rule is flagged once; the same answer sent back stands", async () => {
  const phone = new Phone(
    { kind: "ask", answers: ["Redis", "Cache", "Europe", "0"] },
    { kind: "ask", answers: ["Redis", "Cache", "Europe", "0"] },
  );
  const result = await shadowAsk<never>({
    cwd: ".",
    id: "ask-9",
    toolCallId: "call-15",
    params: { html: STORE_FORM },
    raiser: phone,
  });
  expect(phone.errors).toEqual([
    'Your answer to "Session lifetime (days)" didn\'t fit: must be at least 1.',
  ]);
  expect(phone.raised).toHaveLength(2);
  expect(result.content[0]?.text).toContain('"ttl_days": 0');
});

test("a reply for another form is not sent: the phone is asked again", async () => {
  const phone = new Phone({
    kind: "form",
    fields: [{ kind: "text", title: "Session store", value: "x" }],
  });
  const controller = new AbortController();
  const pending = shadowAsk({
    cwd: ".",
    id: "ask-10",
    toolCallId: "call-16",
    params: { html: STORE_FORM },
    raiser: phone,
    signal: controller.signal,
  });
  await phone.raisedTimes(2);
  expect(phone.errors).toEqual([
    "Your answer didn't fit: the form asks 4 questions and it answered 1.",
  ]);
  controller.abort();
  await expect(pending).rejects.toThrow(/aborted/);
});

test("a form omp refuses never reaches the phone", async () => {
  const phone = new Phone();
  const noNames = await shadowAsk({
    cwd: ".",
    id: "ask-11",
    toolCallId: "call-17",
    params: { html: "<form><p>No names</p><input type='text'></form>" },
    raiser: phone,
  });
  expect(noNames).toEqual({
    content: [
      {
        type: "text",
        text: "Error: the form has no named controls. Put at least one <input>, <select> or <textarea> with a `name` attribute inside the <form>.",
      },
    ],
    details: { answers: [] },
  });
  const noForm = await shadowAsk({
    cwd: ".",
    id: "ask-12",
    toolCallId: "call-18",
    params: {},
    raiser: phone,
  });
  expect(noForm).toEqual({
    content: [
      {
        type: "text",
        text: "Error: ask takes one `html` string holding a <form>.",
      },
    ],
    details: { answers: [] },
    isError: true,
  });
  const split = `<form><fieldset><legend>Store</legend><label><input type="radio" name="a" value="1" checked> A</label><label><input type="radio" name="b" value="2"> B</label></fieldset></form>`;
  const atDesk = await shadowAsk({
    cwd: ".",
    id: "ask-13",
    toolCallId: "call-19",
    params: { html: split },
    raiser: phone,
    invokeLocal: () => Promise.resolve("desk refused it"),
  });
  expect(atDesk).toBe("desk refused it");
  expect(phone.raised).toEqual([]);
});

test("the desk's answer wins and aborts the phone", async () => {
  const phone = new Phone();
  const result = await shadowAsk({
    cwd: ".",
    id: "ask-14",
    toolCallId: "call-20",
    params: { html: STORE_FORM },
    raiser: phone,
    invokeLocal: () => Promise.resolve("desk"),
  });
  expect(result).toBe("desk");
  expect(phone.raised).toHaveLength(1);
  expect(phone.aborted).toBe(true);
});
