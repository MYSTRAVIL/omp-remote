import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  type InteractionFrame,
  type InteractionQuestion,
  type InteractionResponse,
  type SessionMeta,
  UplinkFrame,
} from "@omp-remote/protocol";
import { flushSync, tick } from "svelte";
import { ChatPreferences } from "../src/core/chat-preferences";
import { ComposerDrafts } from "../src/core/composer-drafts";
import { ComposerPreferences } from "../src/core/composer-preferences";
import { RecentPrompts } from "../src/core/recent-prompts";
import { AppStore } from "../src/core/store";
import {
  type TranscriptState,
  emptyTranscript,
  reduceTranscript,
} from "../src/core/transcript";
import {
  HOLD_MS,
  questionAnswer,
  tapAnswer,
  tapQuestion,
} from "../src/ui/conversation/interaction-view";
import type { ControlHandlers } from "../src/ui/handlers";
import { SessionView } from "./fixtures/session-view.svelte";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => {
  GlobalRegistrator.register();
  // happy-dom has no FontFaceSet; the composer only awaits it to re-measure.
  if (!Reflect.has(document, "fonts"))
    Object.defineProperty(document, "fonts", {
      value: { ready: Promise.resolve() },
      configurable: true,
    });
});
afterAll(() => GlobalRegistrator.unregister());

const views: SessionView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.dispose();
  document.body.replaceChildren();
  localStorage.clear();
});

const META: SessionMeta = {
  id: "s1",
  cwd: "/p/alpha",
  project: "alpha",
  model: "host/model",
  title: "s1",
  pid: 1,
  startedAt: 1,
};

interface Reply {
  sessionId: string;
  id: string;
  response: InteractionResponse;
}

interface Harness {
  view: SessionView;
  root: HTMLElement;
  replies: Reply[];
  /** The view's chat preferences: a change applies to it at once. */
  chat: ChatPreferences;
  /** What the next replies resolve with; a function runs per reply. */
  outcome: () => Promise<boolean>;
  /** Fold `frames` into the transcript and redraw with `pending`. */
  draw(frames?: UplinkFrame[], pending?: readonly InteractionFrame[]): void;
}

function mount(): Harness {
  const replies: Reply[] = [];
  const harness: Partial<Harness> & { outcome: () => Promise<boolean> } = {
    outcome: async () => true,
  };
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss: () => {} }),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource-1",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: (sessionId, id, response) => {
      replies.push({ sessionId, id, response });
      return harness.outcome();
    },
    onRenameMachine: () => true,
  };
  const chat = new ChatPreferences();
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    chat,
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  const transcript: TranscriptState = emptyTranscript();
  const draw: Harness["draw"] = (frames = [], pending = []) => {
    for (const frame of frames) reduceTranscript(transcript, frame);
    view.update(META, transcript, handlers, pending, {
      models: [],
      roles: [],
    });
    flushSync();
  };
  return Object.assign(harness, { view, root: view.node, replies, chat, draw });
}

function state(streaming: boolean): UplinkFrame {
  return { t: "state", sessionId: "s1", model: "m", streaming, title: "s1" };
}

function msg(phase: "start" | "update", text: string): UplinkFrame {
  return {
    t: "msg",
    sessionId: "s1",
    phase,
    msgId: "m1",
    role: "assistant",
    text,
  };
}

function ask(
  id: string,
  questions: InteractionQuestion[],
  skipLabel?: string,
): InteractionFrame {
  return {
    t: "interaction",
    sessionId: "s1",
    id,
    payload: {
      kind: "ask",
      questions,
      ...(skipLabel === undefined ? {} : { skipLabel }),
    },
  };
}

/** omp 19's form ask: `question` is the field omp asks now. */
function formAsk(
  id: string,
  question: InteractionQuestion,
  html: string,
  skipLabel?: string,
): InteractionFrame {
  return {
    t: "interaction",
    sessionId: "s1",
    id,
    payload: {
      kind: "ask",
      questions: [question],
      form: { id: "call-1", html },
      ...(skipLabel === undefined ? {} : { skipLabel }),
    },
  };
}

/** An approval asking `choices`, with `decisions` when the agent sends them. */
function approval(
  choices: string[],
  decisions?: ("allow" | "deny")[],
  extra: { terminal?: true; reason?: string; input?: unknown } = {
    terminal: true,
  },
): InteractionFrame {
  return {
    t: "interaction",
    sessionId: "s1",
    id: "a1",
    payload: {
      kind: "approval",
      tool: "edit",
      choices,
      ...(decisions ? { decisions } : {}),
      ...extra,
    },
  };
}

const options = (...labels: string[]) => labels.map((label) => ({ label }));

function find<T extends Element>(root: ParentNode, selector: string): T {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`no ${selector}`);
  return node;
}

function card(h: Harness, id: string): HTMLFormElement {
  return find<HTMLFormElement>(
    h.root,
    `.interaction-card[data-interaction-id="${id}"]`,
  );
}

/** The answer boxes of a card, one per question, in order. */
function answerBoxes(scope: ParentNode): HTMLTextAreaElement[] {
  return [
    ...scope.querySelectorAll<HTMLTextAreaElement>("textarea.question-input"),
  ];
}

function answerBox(scope: ParentNode, index = 0): HTMLTextAreaElement {
  const box = answerBoxes(scope)[index];
  if (!box) throw new Error(`no answer box ${index}`);
  return box;
}

function type(box: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  box.value = text;
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

/** The text a label shows first: an option's label, before any tag. */
function firstText(node: Node): string | undefined {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode())
    if ((text.textContent ?? "").trim() !== "") return text.textContent ?? "";
  return undefined;
}

/** The radio or checkbox for the option labelled exactly `label` in `scope`. */
function option(scope: ParentNode, label: string): HTMLElement {
  for (const node of scope.querySelectorAll("label")) {
    if (firstText(node) !== label) continue;
    const control =
      node.querySelector("input") ??
      (node.htmlFor ? document.getElementById(node.htmlFor) : null);
    if (control instanceof HTMLElement) return control;
  }
  throw new Error(`no option ${label}`);
}

function pick(scope: ParentNode, label: string): void {
  option(scope, label).click();
  flushSync();
}

function isChecked(control: HTMLElement): boolean {
  return control instanceof HTMLInputElement
    ? control.checked
    : control.getAttribute("aria-checked") === "true";
}

/** What a control reports as wrong: its validity message and the messages
 *  it is described by. */
function fieldErrors(box: HTMLElement): string[] {
  const described = (box.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? "");
  const validity =
    box instanceof HTMLInputElement || box instanceof HTMLTextAreaElement
      ? box.validationMessage
      : "";
  return [validity, ...described].filter(Boolean);
}

function status(scope: ParentNode): string {
  return find<HTMLElement>(scope, ".interaction-status").textContent ?? "";
}

/** How the answer is doing, as the card says it aloud and shows it beside Send. */
function progress(scope: ParentNode): string {
  const said = find<HTMLElement>(scope, ".interaction-progress").textContent;
  const hint = scope.querySelector(".interaction-actions .field-hint");
  if (said && hint && hint.textContent?.trim() !== said)
    throw new Error(`the hint shows ${hint.textContent}, not ${said}`);
  return said ?? "";
}

function submit(scope: HTMLFormElement): void {
  find<HTMLButtonElement>(scope, ".interaction-submit").click();
  flushSync();
}

/** Let the promise chains a send awaits settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  await tick();
}

function queue(h: Harness): HTMLElement {
  return find<HTMLElement>(h.root, ".interaction-queue");
}

const BRANCH: InteractionQuestion = {
  question: "Which branch?",
  options: options("main", "dev"),
};
const REMOTE: InteractionQuestion = {
  question: "Which remote?",
  options: options("origin", "github"),
};

/** A lone single-answer question's option button labelled `label`. */
function tapOption(scope: ParentNode, label: string): HTMLButtonElement {
  for (const node of scope.querySelectorAll<HTMLButtonElement>(
    "button.question-option",
  ))
    if (firstText(node) === label) return node;
  throw new Error(`no option button ${label}`);
}

test("a question stays answerable while another entry streams: focus, caret and a half-typed answer survive 50 updates", async () => {
  const h = mount();
  const pending = [ask("q1", [BRANCH])];
  h.draw([state(true), msg("start", "")], pending);
  const box = answerBox(card(h, "q1"));
  box.focus();
  type(box, "feature/half");
  box.setSelectionRange(4, 7);
  for (let update = 1; update <= 50; update++)
    h.draw([msg("update", `token ${update}`)], pending);
  // The stream went through.
  expect(h.root.textContent).toContain("token 50");
  expect(answerBox(card(h, "q1")) === box).toBe(true);
  expect(document.activeElement === box).toBe(true);
  expect(box.value).toBe("feature/half");
  expect([box.selectionStart, box.selectionEnd]).toEqual([4, 7]);

  // A second request arriving mid-stream leaves the first one's typing alone.
  const more = [...pending, ask("q2", [{ question: "Why?" }])];
  for (let update = 51; update <= 55; update++)
    h.draw([msg("update", `token ${update}`)], more);
  expect(answerBox(card(h, "q1")) === box).toBe(true);
  expect(document.activeElement === box).toBe(true);
  expect(box.value).toBe("feature/half");

  submit(card(h, "q1"));
  await settle();
  expect(h.replies).toEqual([
    {
      sessionId: "s1",
      id: "q1",
      response: { kind: "ask", answers: ["feature/half"] },
    },
  ]);
});

test("multi-select labels, a custom answer and host labels reach onInteractionReply unchanged", async () => {
  const h = mount();
  const labels = [
    "Approve Directory: C:\\work, tmp",
    "Run `bun test`",
    "Ünïcødé 🚀",
  ];
  h.draw(
    [state(true)],
    [
      ask("q1", [
        { question: "Which ones?", options: options(...labels), multi: true },
        { question: "Which one?", options: options("  leading space", "B") },
        { question: "Anything else?" },
      ]),
    ],
  );
  const form = card(h, "q1");
  pick(form, labels[0] ?? "");
  pick(form, labels[2] ?? "");
  type(answerBox(form, 0), "  and also this, please ");
  pick(form, "  leading space");
  type(answerBox(form, 2), "  free text\n");
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    {
      kind: "ask",
      answers: [
        "Approve Directory: C:\\work, tmp, Ünïcødé 🚀, and also this, please",
        "  leading space",
        "free text",
      ],
    },
  ]);
});

test("typing clears a picked single answer, and a pick after typing wins over the text", async () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask("q1", [
        BRANCH,
        { question: "Which remote?", options: options("origin", "github") },
      ]),
    ],
  );
  const form = card(h, "q1");
  pick(form, "main");
  expect(isChecked(option(form, "main"))).toBe(true);
  type(answerBox(form, 0), "feature/x");
  flushSync();
  expect(isChecked(option(form, "main"))).toBe(false);

  type(answerBox(form, 1), "upstream");
  pick(form, "github");
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["feature/x", "github"] },
  ]);
});

test("a multi-select keeps its picks when text is typed", async () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask("q1", [
        { question: "Which?", options: options("A", "B"), multi: true },
      ]),
    ],
  );
  const form = card(h, "q1");
  pick(form, "B");
  type(answerBox(form), "C");
  flushSync();
  expect(isChecked(option(form, "B"))).toBe(true);
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["B, C"] },
  ]);
});

test("a multi-select opens with the host's checked options picked, and they send unless unpicked", async () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask("q1", [
        {
          question: "Which?",
          options: options("A", "B", "C"),
          multi: true,
          checked: [0, 2],
        },
      ]),
    ],
  );
  const form = card(h, "q1");
  expect(isChecked(option(form, "A"))).toBe(true);
  expect(isChecked(option(form, "B"))).toBe(false);
  expect(isChecked(option(form, "C"))).toBe(true);
  pick(form, "A");
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["C"] },
  ]);
});

test("an empty send moves focus to the first option and says what is missing", () => {
  const h = mount();
  h.draw([state(true)], [ask("q1", [BRANCH, REMOTE])]);
  const form = card(h, "q1");
  submit(form);
  expect(h.replies).toEqual([]);
  // The group's tab stop: the first radio, as nothing is picked.
  const first = option(form, "main");
  expect(document.activeElement === first).toBe(true);
  expect(first.getAttribute("tabindex")).toBe("0");
  expect(status(form)).toBe("Answer each question before sending.");

  // A one-tap question: its first option button.
  const lone = mount();
  lone.draw([state(true)], [ask("q2", [BRANCH])]);
  const single = card(lone, "q2");
  submit(single);
  expect(lone.replies).toEqual([]);
  expect(document.activeElement === tapOption(single, "main")).toBe(true);
});

test("a lone single-answer question sends an option on one tap, exactly as picking it and pressing Send did; Send still takes typed text", async () => {
  const recommended: InteractionQuestion = {
    question: "Which branch?",
    options: [
      { label: "  main, then dev", description: "the safe one" },
      { label: "Ünïcødé 🚀" },
    ],
    recommended: 0,
  };
  for (const [index, label] of ["  main, then dev", "Ünïcødé 🚀"].entries()) {
    // What the two-tap path sent: the pick wins over any typed text.
    const picked = questionAnswer(recommended, [index], "typed first");
    if (picked === undefined) throw new Error("no answer");
    const twoTap: InteractionResponse = { kind: "ask", answers: [picked] };
    const h = mount();
    h.draw([state(true)], [ask("q1", [recommended])]);
    const form = card(h, "q1");
    // No radios: the options are buttons; the hint says a tap sends.
    expect(form.querySelector('[role="radio"]')).toBeNull();
    expect(form.textContent).toContain(
      "Choose an option to send it, or write your own answer.",
    );
    type(answerBox(form), "typed first");
    tapOption(form, label).click();
    await settle();
    expect(h.replies.map((reply) => reply.response)).toEqual([twoTap]);
    expect(tapAnswer(recommended, index)).toEqual(twoTap);
  }
  // The option's description and its Recommended tag are on the button.
  const tagged = mount();
  tagged.draw([state(true)], [ask("q1", [recommended])]);
  const button = tapOption(card(tagged, "q1"), "  main, then dev");
  expect(button.textContent).toContain("Recommended");
  expect(
    document.getElementById(button.getAttribute("aria-describedby") ?? "")
      ?.textContent,
  ).toBe("the safe one");

  // Typed text and Send: the custom answer, as before.
  const typed = mount();
  typed.draw([state(true)], [ask("q1", [BRANCH])]);
  type(answerBox(card(typed, "q1")), "  feature/x ");
  submit(card(typed, "q1"));
  await settle();
  expect(typed.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["feature/x"] },
  ]);

  // Several questions, or several answers, still wait for Send.
  expect(tapQuestion(ask("q", [BRANCH, REMOTE]).payload)).toBeUndefined();
  expect(
    tapQuestion(ask("q", [{ ...BRANCH, multi: true }]).payload),
  ).toBeUndefined();
  expect(tapQuestion(ask("q", [{ question: "Why?" }]).payload)).toBeUndefined();
  expect(tapQuestion(ask("q", [BRANCH]).payload)).toBe(BRANCH);
});

test("an empty multi-select send moves focus to its first box", () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask("q1", [
        { question: "Which?", options: options("A", "B"), multi: true },
      ]),
    ],
  );
  const form = card(h, "q1");
  submit(form);
  expect(h.replies).toEqual([]);
  expect(document.activeElement === option(form, "A")).toBe(true);
});

test("an empty free-text answer reports how to fix it, and typing clears that", () => {
  const h = mount();
  h.draw([state(true)], [ask("q1", [{ question: "Why?" }])]);
  const form = card(h, "q1");
  submit(form);
  expect(h.replies).toEqual([]);
  const box = answerBox(form);
  expect(fieldErrors(box)).toContain("Write an answer before sending.");
  expect(status(form)).toBe("Answer each question before sending.");
  type(box, "because");
  flushSync();
  expect(fieldErrors(box)).not.toContain("Write an answer before sending.");
});

test("a question its host takes only by its options has no answer box; its form text shows above it", async () => {
  const h = mount();
  const context = "Where should the data live?\n\n- eu: GDPR\n- us: cheaper";
  const region: InteractionQuestion = {
    question: "Region",
    context,
    options: options("eu", "us"),
    optionsOnly: true,
  };
  h.draw(
    [state(true)],
    [
      ask("q1", [
        region,
        { ...REMOTE, multi: true, optionsOnly: true },
        BRANCH,
      ]),
    ],
  );
  const form = card(h, "q1");
  // Only the question that takes typed text has a box.
  expect(answerBoxes(form)).toHaveLength(1);
  expect(form.textContent).toContain("Choose one option.");
  expect(form.textContent).toContain("Choose all that apply.");
  expect(find<HTMLElement>(form, ".question-context").textContent).toBe(
    context,
  );
  pick(form, "us");
  pick(form, "github");
  pick(form, "dev");
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["us", "github", "dev"] },
  ]);

  // A lone one-tap question: buttons, and no box beside them.
  const lone = mount();
  lone.draw([state(true)], [ask("q2", [region])]);
  const single = card(lone, "q2");
  expect(answerBoxes(single)).toHaveLength(0);
  expect(single.textContent).toContain("Choose an option to send it.");
  expect(single.textContent).not.toContain("write your own answer");
});

test("a plan under review shows formatted above its question, not as Markdown source", () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask("q1", [
        {
          question: "Review plan: cache",
          context: "# Cache\n\n1. Add `Cache`\n2. Test it",
          contextFormat: "markdown",
          options: options("Approve and execute"),
        },
      ]),
    ],
  );
  const plan = find<HTMLElement>(card(h, "q1"), ".hp-prose");
  expect(plan.querySelector("h1, h2, h3, h4")?.textContent).toBe("Cache");
  expect(plan.querySelectorAll("ol > li")).toHaveLength(2);
  expect(plan.querySelector("code")?.textContent).toBe("Cache");
});

test("a question card names itself, numbers several questions and marks the recommended option", () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask("q1", [
        { ...BRANCH, recommended: 1 },
        { question: "Which?", options: options("A", "B"), multi: true },
      ]),
      ask("q2", [{ question: "Why?" }]),
    ],
  );
  expect(queue(h).hidden).toBe(false);
  expect(find(queue(h), ".queue-heading").textContent).toBe(
    "Needs your attention · 2",
  );
  const form = card(h, "q1");
  const title = document.getElementById(
    form.getAttribute("aria-labelledby") ?? "",
  );
  expect(title?.textContent).toBe("Your input is needed");
  expect(form.tabIndex).toBe(-1);
  const text = form.textContent ?? "";
  expect(text).toContain("1 / 2");
  expect(text).toContain("2 / 2");
  expect(text).toContain("Choose one option or write your own answer.");
  expect(text).toContain("Choose all that apply. You can add your own answer.");
  expect(find(form, ".interaction-submit").textContent?.trim()).toBe(
    "Send answers",
  );
  // "Recommended" sits on the recommended option's label only.
  const recommended = [...form.querySelectorAll("label")].filter((label) =>
    (label.textContent ?? "").includes("Recommended"),
  );
  expect(recommended.map((label) => firstText(label))).toEqual(["dev"]);
  for (const box of answerBoxes(form)) {
    expect(box.placeholder).toBe("Write your answer…");
    // Named by its own label, described by its question (not an aria-label).
    expect(box.getAttribute("aria-label")).toBeNull();
  }
  const described = (box: HTMLTextAreaElement) =>
    (box.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "");
  expect(described(answerBox(form, 0))).toEqual(["1 / 2 Which branch?"]);
  expect(described(answerBox(form, 1))).toEqual(["2 / 2 Which?"]);

  // One question: no number, a singular send.
  const single = card(h, "q2");
  expect(single.textContent).not.toContain("1 / 1");
  expect(find(single, ".interaction-submit").textContent?.trim()).toBe(
    "Send answer",
  );
  expect(single.textContent).toContain("You can also answer at the terminal.");
});

test("Skip is offered only when the ask names its skip label, and answers every question with exactly that label", async () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      ask(
        "q1",
        [
          { question: "Which one?", options: options("A") },
          { question: "Which one?", options: options("A") },
        ],
        "Chat about this",
      ),
    ],
  );
  expect(h.root.textContent).toContain(
    "Skip keeps the turn running. You can also answer at the terminal.",
  );
  find<HTMLButtonElement>(h.root, ".interaction-skip").click();
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["Chat about this", "Chat about this"] },
  ]);

  // An ask with no skip label has no Skip: nothing would match it.
  const plain = mount();
  plain.draw(
    [state(true)],
    [ask("q1", [{ question: "Which one?", options: options("A") }])],
  );
  expect(plain.root.querySelector(".interaction-skip")).toBeNull();
  expect(plain.root.querySelector(".interaction-submit")).not.toBeNull();
});

test("each of omp's approval choices is a button that replies with its exact label and what it does", async () => {
  const choices = [
    "Approve File",
    "Always Approve File",
    "Approve Once",
    "Approve edit for this session",
    "Deny",
  ];
  const decisions = ["allow", "allow", "allow", "allow", "deny"] as const;
  for (const [index, label] of choices.entries()) {
    const h = mount();
    h.draw([state(true)], [approval(choices, [...decisions])]);
    const buttons = [
      ...h.root.querySelectorAll<HTMLButtonElement>(".approval-choice"),
    ];
    expect(buttons.map((node) => node.textContent?.trim())).toEqual(choices);
    expect(buttons.every((node) => !node.disabled)).toBe(true);
    // Allow choices are solid (Hardpoint's primary variant); Deny is outlined.
    expect(buttons.map((node) => node.dataset.variant === "primary")).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(buttons.at(-1)?.classList.contains("approval-deny")).toBe(true);
    expect(h.root.querySelector(".unsupported-choices")).toBeNull();
    buttons[index]?.click();
    await settle();
    expect(h.replies.map((reply) => reply.response)).toEqual([
      {
        kind: "approval",
        decision: label === "Deny" ? "deny" : "allow",
        choice: label,
      },
    ]);
  }
});

test("an approval without decisions answers Approve and Deny by name and holds back the rest", async () => {
  const h = mount();
  h.draw([state(true)], [approval(["Approve", "Approve Once", "Deny"])]);
  const [approve, once, deny] = [
    ...h.root.querySelectorAll<HTMLButtonElement>(".approval-choice"),
  ];
  expect(approve?.dataset.variant).toBe("primary");
  expect(once?.disabled).toBe(true);
  expect(deny?.classList.contains("approval-deny")).toBe(true);
  const unsupported = find<HTMLElement>(h.root, ".unsupported-choices");
  expect(once?.getAttribute("aria-describedby")).toBe(unsupported.id);
  deny?.click();
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "approval", decision: "deny", choice: "Deny" },
  ]);
});

test("an approval names the tool, its reason and input, and says whether the terminal also waits", () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      approval(["Approve", "Deny"], undefined, {
        reason: "Edits the config",
        input: { path: "a.ts" },
      }),
    ],
  );
  const form = card(h, "a1");
  const title = document.getElementById(
    form.getAttribute("aria-labelledby") ?? "",
  );
  expect(title?.textContent).toBe("Approval needed");
  const text = form.textContent ?? "";
  expect(text).toContain(
    "Time-sensitive. Unanswered approvals expire and block the tool.",
  );
  expect(text).toContain("edit");
  expect(text).toContain("Edits the config");
  expect(text).toContain("Tool input");
  expect(text).toContain(JSON.stringify({ path: "a.ts" }, null, 2));

  const terminal = mount();
  terminal.draw([state(true)], [approval(["Approve", "Deny"])]);
  expect(terminal.root.textContent).toContain(
    "Waiting for your answer. You can also answer at the terminal.",
  );
});

test("while a reply is in flight the card is busy and takes no second send; a refused send keeps the answer", async () => {
  const h = mount();
  const reply = Promise.withResolvers<boolean>();
  h.outcome = () => reply.promise;
  h.draw([state(true)], [ask("q1", [BRANCH])]);
  const form = card(h, "q1");
  const box = answerBox(form);
  type(box, "because");
  box.focus();
  box.setSelectionRange(2, 5);
  submit(form);
  expect(form.getAttribute("aria-busy")).toBe("true");
  expect(progress(form)).toBe("Sending…");
  expect(status(form)).toBe("");
  // Every control waits while the answer is on its way.
  expect(find<HTMLButtonElement>(form, ".interaction-submit").disabled).toBe(
    true,
  );
  expect(box.disabled).toBe(true);
  expect(tapOption(form, "main").disabled).toBe(true);
  submit(form);
  expect(h.replies).toHaveLength(1);

  reply.resolve(false);
  await settle();
  expect(form.getAttribute("aria-busy")).toBeNull();
  expect(status(form)).toBe(
    "Not sent. Check the connection and try again; your answer is still here.",
  );
  expect(answerBox(card(h, "q1")) === box).toBe(true);
  expect(box.value).toBe("because");
  expect(find<HTMLButtonElement>(form, ".interaction-submit").disabled).toBe(
    false,
  );
  expect(box.disabled).toBe(false);
  expect(tapOption(form, "main").disabled).toBe(false);
  // Focus and the selection come back to the answer box.
  expect(document.activeElement === box).toBe(true);
  expect([box.selectionStart, box.selectionEnd]).toEqual([2, 5]);

  h.outcome = async () => {
    throw new Error("socket closed");
  };
  submit(form);
  await settle();
  expect(status(form)).toBe("Not sent. Try again; your answer is still here.");
  expect(box.value).toBe("because");
});

test("a sent answer takes its card away at once, before the queue redraws", async () => {
  const h = mount();
  const pending = [ask("q1", [BRANCH]), ask("q2", [{ question: "Why?" }])];
  h.draw([state(true)], pending);
  tapOption(card(h, "q1"), "dev").click();
  await settle();
  expect(h.root.querySelector('[data-interaction-id="q1"]')).toBeNull();
  expect(h.root.querySelector('[data-interaction-id="q2"]')).not.toBeNull();
  // The store drops it; the redraw agrees.
  h.draw([], [pending[1] as InteractionFrame]);
  expect(h.root.querySelectorAll(".interaction-card")).toHaveLength(1);
});

test("a request that expires or is answered elsewhere leaves; focus in it moves to the next card, then to the composer", () => {
  const h = mount();
  const first = ask("q1", [BRANCH]);
  const second = ask("q2", [{ question: "Why?" }]);
  h.draw([state(true)], [first, second]);
  // Focus in a card that stays does not move when another one leaves.
  answerBox(card(h, "q1")).focus();
  h.draw([], [first]);
  expect(document.activeElement === answerBox(card(h, "q1"))).toBe(true);

  h.draw([], [first, second]);
  answerBox(card(h, "q2")).focus();
  h.draw([], [first]);
  expect(h.root.querySelector('[data-interaction-id="q2"]')).toBeNull();
  expect(document.activeElement === card(h, "q1")).toBe(true);
  expect(find(queue(h), ".queue-heading").textContent).toBe(
    "Needs your attention · 1",
  );

  h.draw([], []);
  expect(queue(h).hidden).toBe(true);
  // The composer's message box.
  expect(document.activeElement === find(h.root, ".composer textarea")).toBe(
    true,
  );
});

test("when an ended session's last request leaves with focus in it, the title takes focus", () => {
  const h = mount();
  h.draw([state(true)], [ask("q1", [BRANCH])]);
  answerBox(card(h, "q1")).focus();
  h.draw([{ t: "bye", sessionId: "s1" }], []);
  const title = document.getElementById(
    h.root.getAttribute("aria-labelledby") ?? "",
  );
  expect(document.activeElement === title).toBe(true);
});

test("a reply that settles after its request left changes nothing", async () => {
  const h = mount();
  const reply = Promise.withResolvers<boolean>();
  h.outcome = () => reply.promise;
  h.draw([state(true)], [ask("q1", [{ question: "Why?" }])]);
  type(answerBox(card(h, "q1")), "because");
  submit(card(h, "q1"));
  h.draw([], []);
  reply.resolve(false);
  await settle();
  expect(h.root.querySelector(".interaction-card")).toBeNull();
  expect(queue(h).hidden).toBe(true);
});

test("typed answer text is a draft; a picked option alone is not", () => {
  const h = mount();
  h.draw([state(true)], [ask("q1", [BRANCH, REMOTE])]);
  const form = card(h, "q1");
  pick(form, "main");
  expect(h.view.hasDraft()).toBe(false);
  answerBox(form).value = "   ";
  expect(h.view.hasDraft()).toBe(false);
  answerBox(form).value = "feature/x";
  expect(h.view.hasDraft()).toBe(true);
});

/** An omp 19 ask form: an intro with a line break, a list, a fieldset per
 *  choice (each with omp's Other), a required text area and a text input. */
const RELEASE_FORM = `<form>
  <p>Pick how to <strong>ship</strong> this build.<br>Defaults are my picks.</p>
  <ul><li>Fast path skips the soak</li><li>Safe path waits a day</li></ul>
  <fieldset>
    <legend>Release channel</legend>
    <p>Where the build goes first.</p>
    <label><input type="radio" name="channel" value="beta" checked> Beta</label>
    <label><input type="radio" name="channel" value="stable"> Stable</label>
  </fieldset>
  <fieldset>
    <legend>Checks to run</legend>
    <label><input type="checkbox" name="checks" value="lint" checked> Lint</label>
    <label><input type="checkbox" name="checks" value="tests" checked> Tests</label>
    <label><input type="checkbox" name="checks" value="e2e"> End to end</label>
  </fieldset>
  <label>Release notes <textarea name="notes" required>First cut</textarea></label>
  <label>Version <input name="version" value="1.0.0"></label>
</form>`;

/** omp's request for the form's first field: its title, its labels, then omp's Other. */
const CHANNEL: InteractionQuestion = {
  question: "Where the build goes first.",
  options: options("Beta", "Stable", "Other (type your own)"),
};

/** The text input or area named exactly `name` by its label in `scope`. */
function textBox(
  scope: ParentNode,
  name: string,
): HTMLInputElement | HTMLTextAreaElement {
  for (const label of scope.querySelectorAll("label")) {
    if (label.textContent !== name) continue;
    const control = document.getElementById(label.htmlFor);
    if (
      control instanceof HTMLInputElement ||
      control instanceof HTMLTextAreaElement
    )
      return control;
  }
  throw new Error(`no text box ${name}`);
}

function fieldset(scope: ParentNode, index: number): HTMLElement {
  const node = scope.querySelectorAll<HTMLElement>("fieldset")[index];
  if (!node) throw new Error(`no fieldset ${index}`);
  return node;
}

/** The name an element takes from `aria-labelledby`. */
function labelledBy(node: Element): string {
  return (node.getAttribute("aria-labelledby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
}

test("an omp form shows whole: its intro, each fieldset's legend and text, a list, and every field with omp's defaults", () => {
  const h = mount();
  h.draw(
    [state(true)],
    [formAsk("f1", CHANNEL, RELEASE_FORM, "Chat about this")],
  );
  const form = card(h, "f1");
  const intro = find<HTMLElement>(form, ".ask-form p");
  expect(intro.textContent).toBe(
    "Pick how to ship this build.\nDefaults are my picks.",
  );
  expect(find(intro, "strong").textContent).toBe("ship");
  expect(
    [...form.querySelectorAll(".ask-form li")].map((item) => item.textContent),
  ).toEqual(["Fast path skips the soak", "Safe path waits a day"]);
  const channel = fieldset(form, 0);
  const checks = fieldset(form, 1);
  expect(find(channel, "legend").textContent).toBe("Release channel");
  expect(find(channel, "p").textContent).toBe("Where the build goes first.");
  expect(find(checks, "legend").textContent).toBe("Checks to run");

  // omp's defaults: the checked radio and boxes, each field's text.
  expect(isChecked(option(form, "Beta"))).toBe(true);
  expect(isChecked(option(form, "Stable"))).toBe(false);
  expect(isChecked(option(form, "Lint"))).toBe(true);
  expect(isChecked(option(form, "Tests"))).toBe(true);
  expect(isChecked(option(form, "End to end"))).toBe(false);
  expect(textBox(form, "Release notes").value).toBe("First cut");
  expect(textBox(form, "Version").value).toBe("1.0.0");
  // A group is named by omp's title for it, which the text around it shows.
  expect(labelledBy(find(channel, '[role="radiogroup"]'))).toBe(
    "Where the build goes first.",
  );
  expect(labelledBy(find(checks, '[role="group"]'))).toBe("Checks to run");
  // Each choice offers omp's Other in a box of its own.
  expect(textBox(channel, "Other answer").value).toBe("");
  expect(textBox(checks, "Other answer").value).toBe("");

  // No question view, and no Skip: omp's form dialog has none.
  expect(form.querySelector(".question")).toBeNull();
  expect(form.querySelector(".interaction-skip")).toBeNull();
  expect(find(form, ".interaction-submit").textContent?.trim()).toBe(
    "Send answers",
  );
});

test("a form sends every field at once, as edited: a changed radio, an unchecked default, own text and edited text", async () => {
  const h = mount();
  h.draw([state(true)], [formAsk("f1", CHANNEL, RELEASE_FORM)]);
  const form = card(h, "f1");
  pick(form, "Stable");
  pick(form, "Tests");
  type(textBox(fieldset(form, 1), "Other answer"), "  Docs build ");
  type(textBox(form, "Version"), "1.1.0");
  flushSync();
  submit(form);
  await settle();
  expect(h.replies).toEqual([
    {
      sessionId: "s1",
      id: "f1",
      response: {
        kind: "form",
        fields: [
          {
            kind: "choice",
            title: "Where the build goes first.",
            options: ["Beta", "Stable"],
            multi: false,
            picks: [1],
          },
          {
            kind: "choice",
            title: "Checks to run",
            options: ["Lint", "Tests", "End to end"],
            multi: true,
            picks: [0],
            text: "Docs build",
          },
          { kind: "text", title: "Release notes", value: "First cut" },
          { kind: "text", title: "Version", value: "1.1.0" },
        ],
      },
    },
  ]);
});

test("in a form, own text replaces a single choice's pick, and a pick clears that text", async () => {
  const h = mount();
  h.draw([state(true)], [formAsk("f1", CHANNEL, RELEASE_FORM)]);
  const form = card(h, "f1");
  const other = textBox(fieldset(form, 0), "Other answer");
  type(other, "canary");
  flushSync();
  expect(isChecked(option(form, "Beta"))).toBe(false);
  pick(form, "Stable");
  expect(other.value).toBe("");
  type(other, "nightly");
  flushSync();
  expect(isChecked(option(form, "Stable"))).toBe(false);
  submit(form);
  await settle();
  const response = h.replies[0]?.response;
  expect(response?.kind === "form" ? response.fields[0] : undefined).toEqual({
    kind: "choice",
    title: "Where the build goes first.",
    options: ["Beta", "Stable"],
    multi: false,
    picks: [],
    text: "nightly",
  });
});

test("a form with a wrong answer sends nothing, says what is wrong under the field and focuses it", () => {
  const h = mount();
  h.draw([state(true)], [formAsk("f1", CHANNEL, RELEASE_FORM)]);
  const form = card(h, "f1");
  const notes = textBox(form, "Release notes");
  type(notes, "");
  flushSync();
  submit(form);
  expect(h.replies).toEqual([]);
  expect(fieldErrors(notes)).toContain("Required");
  expect(notes.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement === notes).toBe(true);
  expect(status(form)).toBe("Check the marked answers before sending.");
  type(notes, "Ready");
  flushSync();
  expect(fieldErrors(notes)).not.toContain("Required");
});

test("a single choice omp asks needs a pick or own text, even when the form does not require one", async () => {
  const h = mount();
  const html = `<form><p>Which region?</p>
    <label><input type="radio" name="region" value="eu"> EU</label>
    <label><input type="radio" name="region" value="us"> US</label></form>`;
  h.draw(
    [state(true)],
    [
      formAsk(
        "f1",
        {
          question: "Which region?",
          options: options("EU", "US", "Other (type your own)"),
        },
        html,
      ),
    ],
  );
  const form = card(h, "f1");
  submit(form);
  expect(h.replies).toEqual([]);
  expect(fieldErrors(find(form, '[role="radiogroup"]'))).toContain(
    "Choose one",
  );
  expect(document.activeElement === option(form, "EU")).toBe(true);
  type(textBox(form, "Other answer"), "APAC");
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    {
      kind: "form",
      fields: [
        {
          kind: "choice",
          title: "Which region?",
          options: ["EU", "US"],
          multi: false,
          picks: [],
          text: "APAC",
        },
      ],
    },
  ]);
});

test("fields before the one omp asks now show disabled and are not sent", async () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      formAsk(
        "f1",
        {
          question: "Checks to run",
          options: options(
            "Lint",
            "Tests",
            "End to end",
            "Other (type your own)",
            "Next →",
          ),
          multi: true,
          checked: [0, 1],
        },
        RELEASE_FORM,
      ),
    ],
  );
  const form = card(h, "f1");
  expect(option(form, "Beta").hasAttribute("disabled")).toBe(true);
  expect(textBox(fieldset(form, 0), "Other answer").disabled).toBe(true);
  expect(option(form, "Lint").hasAttribute("disabled")).toBe(false);
  submit(form);
  await settle();
  const response = h.replies[0]?.response;
  expect(
    response?.kind === "form"
      ? response.fields.map((field) => field.title)
      : [],
  ).toEqual(["Checks to run", "Release notes", "Version"]);
});

test("a form ask whose question matches no field of its form shows the plain question", () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      formAsk(
        "f1",
        {
          question: "Where the build goes first.",
          options: options("Beta", "Nightly"),
        },
        RELEASE_FORM,
      ),
    ],
  );
  const form = card(h, "f1");
  expect(form.querySelector(".ask-form")).toBeNull();
  expect(tapOption(form, "Nightly").disabled).toBe(false);
  expect(answerBoxes(form)).toHaveLength(1);
});

/** An omp 19.4 ask of yes/no cards: an intro, then a `<booldeck>` whose
 *  cards hold text, a Mermaid diagram and a highlight. */
const DECK_FORM = `<form>
  <p>Triage these findings.</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one"><p>N+1 queries in <code>/orders</code></p>
      <pre class="mermaid">flowchart LR
  A --> B</pre></card>
    <card name="stale_badge" no="Keep"><p>Badge lags after <mark>logout</mark></p></card>
    <card name="logo"><p>New logo</p><svg viewBox="0 0 40 20" aria-label="Logo draft"><rect width="40" height="20" fill="var(--accent)"/></svg></card>
  </booldeck>
</form>`;

/** omp's request for the deck's first card: its title, its two sides, Skip. */
const FIRST_CARD: InteractionQuestion = {
  question: "N+1 queries in /orders",
  options: options("Fix", "Ignore", "Skip"),
};

function deckCard(scope: ParentNode, index: number): HTMLElement {
  const node = scope.querySelectorAll<HTMLElement>(".ask-card")[index];
  if (!node) throw new Error(`no card ${index}`);
  return node;
}

test("a form of yes/no cards shows whole: each card's content and its own sides, Skip picked; the verdicts go in order", async () => {
  const h = mount();
  h.draw([state(true)], [formAsk("f1", FIRST_CARD, DECK_FORM)]);
  const form = card(h, "f1");
  expect(find(form, ".ask-form p").textContent).toBe("Triage these findings.");
  expect(form.querySelectorAll(".ask-card")).toHaveLength(3);
  const first = deckCard(form, 0);
  expect(find(first, "p").textContent).toBe("N+1 queries in /orders");
  // A diagram shows as its source.
  expect(find(first, "pre").textContent).toBe("flowchart LR\n  A --> B");
  expect(find(deckCard(form, 1), "mark").textContent).toBe("logout");
  // An svg is drawn, at the size its viewBox states.
  const logo = find(
    deckCard(form, 2),
    'button[aria-label="Open Logo draft"] img',
  );
  expect(logo.getAttribute("src")).toStartWith("data:image/svg+xml;base64,");
  expect(logo.getAttribute("width")).toBe("40");
  // Each card offers its own sides and Skip, which it starts on; its group
  // is named by omp's title for the card.
  expect(isChecked(option(first, "Skip"))).toBe(true);
  expect(isChecked(option(first, "Fix"))).toBe(false);
  expect(labelledBy(find(first, '[role="radiogroup"]'))).toBe(
    "N+1 queries in /orders",
  );
  expect(option(deckCard(form, 1), "Keep").hasAttribute("disabled")).toBe(
    false,
  );
  expect(find(form, ".interaction-submit").textContent?.trim()).toBe(
    "Send answers",
  );

  pick(first, "Fix");
  pick(deckCard(form, 1), "Keep");
  expect(h.view.hasDraft()).toBe(true);
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    {
      kind: "form",
      fields: [
        {
          kind: "card",
          title: "N+1 queries in /orders",
          yes: "Fix",
          no: "Ignore",
          verdict: true,
        },
        {
          kind: "card",
          title: "Badge lags after logout",
          yes: "Fix",
          no: "Keep",
          verdict: false,
        },
        { kind: "card", title: "New logo", yes: "Fix", no: "Ignore" },
      ],
    },
  ]);
});

/** A form with fields and then cards (omp's own dialogs; its `ask` keeps a
 *  deck alone). */
const MIXED_FORM = `<form>
  <p>Which region?</p>
  <label><input type="radio" name="region" value="eu" checked> EU</label>
  <label><input type="radio" name="region" value="us"> US</label>
  <booldeck><card name="ship"><p>Ship it?</p></card></booldeck>
</form>`;

test("a form's cards follow its fields: asked from the first field, both go; asked at a card, the fields before it wait", async () => {
  const h = mount();
  h.draw(
    [state(true)],
    [
      formAsk(
        "f1",
        {
          question: "Which region?",
          options: options("EU", "US", "Other (type your own)"),
        },
        MIXED_FORM,
      ),
    ],
  );
  const whole = card(h, "f1");
  pick(deckCard(whole, 0), "Yes");
  submit(whole);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    {
      kind: "form",
      fields: [
        {
          kind: "choice",
          title: "Which region?",
          options: ["EU", "US"],
          multi: false,
          picks: [0],
        },
        {
          kind: "card",
          title: "Ship it?",
          yes: "Yes",
          no: "No",
          verdict: true,
        },
      ],
    },
  ]);

  // The region is answered already: omp asks the card now.
  const later = mount();
  later.draw(
    [state(true)],
    [
      formAsk(
        "f2",
        { question: "Ship it?", options: options("Yes", "No", "Skip") },
        MIXED_FORM,
      ),
    ],
  );
  const atCard = card(later, "f2");
  expect(option(atCard, "EU").hasAttribute("disabled")).toBe(true);
  expect(option(deckCard(atCard, 0), "No").hasAttribute("disabled")).toBe(
    false,
  );
  expect(find(atCard, ".interaction-submit").textContent?.trim()).toBe(
    "Send answer",
  );
  pick(deckCard(atCard, 0), "No");
  submit(atCard);
  await settle();
  expect(later.replies.map((reply) => reply.response)).toEqual([
    {
      kind: "form",
      fields: [
        {
          kind: "card",
          title: "Ship it?",
          yes: "Yes",
          no: "No",
          verdict: false,
        },
      ],
    },
  ]);
});

// A multi-part ask on the Collab route: omp asks each question as its own
// request, so the next part reaches the store a round trip after the answer.

interface Timer {
  fn: () => void;
  ms: number;
  cancelled: boolean;
}

/** The view fed by a real store, the way the workspace feeds it, with the
 *  reply handler main.ts has (send, then drop the request from the store)
 *  and a clock that runs only when the test says. `late`: the view redraws
 *  only when `draw` or `apply` says, so the store's drop of an answered
 *  request can land after the answer's own work, as it did in Chromium.
 *  `gate.ack`: what a reply waits for before the store drops the request. */
function mountStore(late = false) {
  const store = new AppStore();
  store.setMachineList(["m1"]);
  store.applyFrame("m1", { t: "sessions", sessions: [META] });
  const gate = { ack: Promise.resolve() };
  const timers: Timer[] = [];
  const replies: Reply[] = [];
  const handlers: ControlHandlers = {
    onSelect: () => {},
    onBack: () => {},
    onOverlay: () => ({ dismiss: () => {} }),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource-1",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onRenameMachine: () => true,
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onInteractionReply: async (sessionId, id, response) => {
      if (!store.pendingInteractions(sessionId).some((r) => r.id === id))
        return true;
      replies.push({ sessionId, id, response });
      // The control frame goes out on the sealed channel first.
      await gate.ack;
      store.dismissInteraction(sessionId, id);
      return true;
    },
  };
  const view = new SessionView(
    META,
    handlers,
    new ComposerPreferences(),
    new ChatPreferences(),
    new ComposerDrafts(localStorage),
    new RecentPrompts(localStorage),
  );
  views.push(view);
  document.body.append(view.node);
  const draw = (): void => {
    view.update(
      META,
      store.transcriptFor("s1") ?? emptyTranscript(),
      handlers,
      store.pendingInteractions("s1"),
      { models: [], roles: [] },
    );
  };
  const unsubscribe = store.subscribe(() => {
    if (!late) draw();
  });
  /** Apply `frame` as an inbound frame from the session's machine. */
  const apply = (frame: unknown): void => {
    store.applyFrame("m1", UplinkFrame.parse(frame));
    draw();
  };
  apply(state(true));
  return {
    store,
    root: view.node,
    timers,
    replies,
    gate,
    apply,
    draw,
    unsubscribe,
  };
}

function cardIn(root: ParentNode, id: string): HTMLFormElement {
  return find<HTMLFormElement>(
    root,
    `.interaction-card[data-interaction-id="${id}"]`,
  );
}

/** The header's "N to answer", or undefined when nothing waits. */
function toAnswer(root: ParentNode): string | undefined {
  return [...root.querySelectorAll<HTMLButtonElement>("header button")]
    .find((node) => /to answer/.test(node.textContent ?? ""))
    ?.textContent?.trim();
}

function placeholder(root: ParentNode): string {
  return find<HTMLTextAreaElement>(root, ".composer textarea").placeholder;
}

/** The ask's card once it ended: what the translator sends at the end of
 *  the whole ask. */
const askEnd = {
  t: "tool",
  sessionId: "s1",
  callId: "call-ask",
  name: "ask",
  phase: "end",
  status: "done",
  preview: "Which branch? main",
};

test("a two-part ask keeps its card's place from the answer to the next part, as the store applies them", async () => {
  // The store's drop of part 1 reaches the view after the answer went.
  const s = mountStore(true);
  s.apply(ask("q1", [BRANCH]));
  const section = find<HTMLElement>(s.root, ".interaction-queue");
  const slot = find<HTMLElement>(section, ".interaction-slot");
  // Everything the queue loses or hides from here on.
  const changes: string[] = [];
  const watch = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes")
        changes.push(`hidden=${section.hidden}`);
      for (const node of record.removedNodes)
        if (node === slot) changes.push("slot removed");
    }
  });
  watch.observe(section, {
    attributes: true,
    attributeFilter: ["hidden"],
    childList: true,
    subtree: true,
  });

  // Part 1, answered with own text while its box has focus.
  const box = answerBox(cardIn(s.root, "q1"));
  type(box, "staging");
  box.focus();
  submit(cardIn(s.root, "q1"));
  await settle();
  // The store's redraw lands now; the card still holds.
  expect(cardIn(s.root, "q1").classList.contains("is-held")).toBe(true);
  s.draw();
  expect(s.replies.map((reply) => reply.id)).toEqual(["q1"]);
  expect(s.store.pendingInteractions("s1")).toHaveLength(0);
  // The store dropped it, and the card keeps its place, its answer sent.
  const first = cardIn(s.root, "q1");
  expect(slot.contains(first)).toBe(true);
  expect(first.classList.contains("is-held")).toBe(true);
  expect(progress(first)).toBe("Sent.");
  expect(answerBox(first).disabled).toBe(true);
  expect(section.hidden).toBe(false);
  expect(find(section, ".queue-heading").textContent).toBe(
    "Needs your attention · 1",
  );
  // The session still asks: the header and the composer say so.
  expect(toAnswer(s.root)).toBe("1 to answer");
  expect(placeholder(s.root)).toBe("Queues behind the question…");
  // An answered card is not a draft the update reload would keep.
  expect(s.root.querySelector(".interaction-card:not(.is-held)")).toBeNull();
  expect(s.timers.map((timer) => timer.ms)).toEqual([HOLD_MS]);

  // A round trip later: omp ends part 1 and asks part 2.
  s.apply({
    t: "interactionEnd",
    sessionId: "s1",
    id: "q1",
    reason: "resolved",
  });
  expect(cardIn(s.root, "q1").classList.contains("is-held")).toBe(true);
  s.apply(ask("q2", [REMOTE]));
  const second = cardIn(s.root, "q2");
  // Part 2 is drawn in part 1's place: the same block, never hidden between.
  expect(find<HTMLElement>(section, ".interaction-slot") === slot).toBe(true);
  expect(slot.contains(second)).toBe(true);
  expect(s.root.querySelector('[data-interaction-id="q1"]')).toBeNull();
  expect(second.classList.contains("is-followup")).toBe(true);
  expect(second.classList.contains("is-held")).toBe(false);
  expect(tapOption(second, "origin").disabled).toBe(false);
  watch.takeRecords();
  watch.disconnect();
  expect(changes).toEqual([]);
  expect(s.timers[0]?.cancelled).toBe(true);
  // Focus was in part 1: part 2 takes it.
  expect(document.activeElement === second).toBe(true);
  expect(toAnswer(s.root)).toBe("1 to answer");

  // The last part: it holds until the ask's card says the session moved on.
  tapOption(second, "origin").click();
  await settle();
  expect(s.replies.map((reply) => reply.id)).toEqual(["q1", "q2"]);
  expect(cardIn(s.root, "q2").classList.contains("is-held")).toBe(true);
  s.apply({
    t: "interactionEnd",
    sessionId: "s1",
    id: "q2",
    reason: "resolved",
  });
  s.apply(askEnd);
  expect(s.root.querySelector(".interaction-card")).toBeNull();
  expect(section.hidden).toBe(true);
  expect(toAnswer(s.root)).toBeUndefined();
  expect(placeholder(s.root)).toBe("Message OMP…");
  expect(s.timers[1]?.cancelled).toBe(true);
  s.unsubscribe();
});

test("an answered card that no part follows leaves when its hold passes, or at once when the session ends", async () => {
  const s = mountStore();
  s.apply(ask("q1", [BRANCH]));
  tapOption(cardIn(s.root, "q1"), "main").click();
  await settle();
  expect(cardIn(s.root, "q1").classList.contains("is-held")).toBe(true);
  const [timer] = s.timers;
  expect(timer?.ms).toBe(HOLD_MS);
  timer?.fn();
  flushSync();
  expect(s.root.querySelector(".interaction-card")).toBeNull();
  expect(find<HTMLElement>(s.root, ".interaction-queue").hidden).toBe(true);
  expect(toAnswer(s.root)).toBeUndefined();

  s.apply(ask("q3", [REMOTE]));
  tapOption(cardIn(s.root, "q3"), "github").click();
  await settle();
  expect(cardIn(s.root, "q3").classList.contains("is-held")).toBe(true);
  s.apply({ t: "bye", sessionId: "s1" });
  expect(s.root.querySelector(".interaction-card")).toBeNull();
  expect(find<HTMLElement>(s.root, ".interaction-queue").hidden).toBe(true);
  expect(s.timers[1]?.cancelled).toBe(true);
  s.unsubscribe();
});

test("an answer while another request shows leaves at once; a request asked again after its answer is answerable in its place", async () => {
  const s = mountStore();
  s.apply(ask("q1", [BRANCH]));
  s.apply(approval(["Approve", "Deny"], ["allow", "deny"]));
  tapOption(cardIn(s.root, "q1"), "main").click();
  await settle();
  expect(s.root.querySelector('[data-interaction-id="q1"]')).toBeNull();
  expect(s.timers).toHaveLength(0);
  s.apply({
    t: "interactionEnd",
    sessionId: "s1",
    id: "a1",
    reason: "resolved",
  });

  s.apply(ask("q2", [REMOTE]));
  const slot = find<HTMLElement>(s.root, ".interaction-slot");
  tapOption(cardIn(s.root, "q2"), "origin").click();
  await settle();
  expect(cardIn(s.root, "q2").classList.contains("is-held")).toBe(true);
  // The host lost the answer and asks the same request again.
  s.apply(ask("q2", [REMOTE]));
  const again = cardIn(s.root, "q2");
  expect(slot.contains(again)).toBe(true);
  expect(again.classList.contains("is-held")).toBe(false);
  expect(progress(again)).toBe("");
  expect(tapOption(again, "origin").disabled).toBe(false);
  expect(s.timers[0]?.cancelled).toBe(true);
  s.unsubscribe();
});

test("a request that shows while the only card's answer goes keeps its own card, its draft and focus", async () => {
  const s = mountStore();
  const ack = Promise.withResolvers<void>();
  s.gate.ack = ack.promise;
  s.apply(ask("q1", [BRANCH]));
  tapOption(cardIn(s.root, "q1"), "main").click();
  await settle();
  s.apply(ask("q9", [{ question: "Why?" }]));
  const other = cardIn(s.root, "q9");
  const box = answerBox(other);
  type(box, "my draft");
  box.focus();

  ack.resolve();
  await settle();
  expect(s.replies.map((reply) => reply.id)).toEqual(["q1"]);
  expect(s.root.querySelector('[data-interaction-id="q1"]')).toBeNull();
  expect(cardIn(s.root, "q9") === other).toBe(true);
  expect(other.classList.contains("is-followup")).toBe(false);
  expect(answerBox(other).value).toBe("my draft");
  expect(document.activeElement === box).toBe(true);
  expect(s.timers).toHaveLength(0);
  s.unsubscribe();
});

// Settings > Chat > Questions, "One at a time": an ask of several questions
// shows one per step, with Back and Next.

/** An omp form of four questions: an intro, a fieldset with its own text,
 *  text between fields and a required text area. */
const STEP_FORM = `<form>
  <p>A few things about the release.</p>
  <fieldset>
    <legend>Release channel</legend>
    <p>Where the build goes first.</p>
    <label><input type="radio" name="channel" value="beta" checked> Beta</label>
    <label><input type="radio" name="channel" value="stable"> Stable</label>
  </fieldset>
  <p>Checks to run</p>
  <label><input type="checkbox" name="checks" value="lint" checked> Lint</label>
  <label><input type="checkbox" name="checks" value="tests"> Tests</label>
  <p>Say what changed.</p>
  <label>Release notes <textarea name="notes" required></textarea></label>
  <label>Version <input name="version" value="1.0.0"></label>
</form>`;

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

/** Whether the form text `text` (a paragraph or legend) shows. */
function textShown(scope: ParentNode, text: string): boolean {
  const node = [...scope.querySelectorAll("p, legend")].find(
    (candidate) => candidate.textContent === text,
  );
  if (!node) throw new Error(`no text ${text}`);
  return visible(node);
}

/** The step bar as it is read: its name and value, or undefined without one. */
function stepBar(scope: ParentNode): string | undefined {
  const bar = scope.querySelector(".interaction-steps");
  return bar
    ? `${labelledBy(bar)}: ${bar.getAttribute("aria-valuetext")}`
    : undefined;
}

function stepButton(
  scope: ParentNode,
  name: "back" | "next",
): HTMLButtonElement {
  return find<HTMLButtonElement>(scope, `.interaction-${name}`);
}

function next(scope: HTMLFormElement): void {
  stepButton(scope, "next").click();
  flushSync();
}

function back(scope: HTMLFormElement): void {
  stepButton(scope, "back").click();
  flushSync();
}

/** The fields a form shows, each by its name, omp's title: the first text
 *  it holds. */
function shownFields(scope: ParentNode): string[] {
  return [...scope.querySelectorAll<HTMLElement>(".ask-field")]
    .filter(visible)
    .map((field) => firstText(field)?.trim() ?? "");
}

/** omp's titles of the fields of `STEP_FORM`, in order. */
const RELEASE_TITLES = [
  "Where the build goes first.",
  "Checks to run",
  "Release notes",
  "Version",
];

/** The answers the release form takes in both layouts, from omp's defaults:
 *  Stable, Tests too, notes and a new version. */
function answerRelease(form: HTMLFormElement): void {
  pick(form, "Stable");
  pick(form, "Tests");
  type(textBox(form, "Release notes"), "Ready");
  type(textBox(form, "Version"), "1.1.0");
  flushSync();
}

test("one at a time, a form shows a question per step with its own text; Next checks the step, Back keeps every answer, Enter goes on, and the last step sends what the whole form sends", async () => {
  const whole = mount();
  whole.draw([state(true)], [formAsk("f1", CHANNEL, STEP_FORM)]);
  const all = card(whole, "f1");
  expect(stepBar(all)).toBeUndefined();
  answerRelease(all);
  submit(all);
  await settle();
  expect(whole.replies).toHaveLength(1);

  const h = mount();
  h.chat.setQuestionLayout("steps");
  h.draw([state(true)], [formAsk("f2", CHANNEL, STEP_FORM)]);
  const form = card(h, "f2");
  // Step 1: the intro, the fieldset's legend and text, and its radios.
  expect(stepBar(form)).toBe("Question: 1 of 4");
  expect(textShown(form, "A few things about the release.")).toBe(true);
  expect(textShown(form, "Release channel")).toBe(true);
  expect(textShown(form, "Where the build goes first.")).toBe(true);
  expect(textShown(form, "Checks to run")).toBe(false);
  expect(textShown(form, "Say what changed.")).toBe(false);
  expect(shownFields(form)).toEqual(["Where the build goes first."]);
  expect(stepButton(form, "back").disabled).toBe(true);
  expect(form.querySelector(".interaction-submit")).toBeNull();

  // Step 2: the text before the checks and the checks; the fieldset goes.
  next(form);
  expect(stepBar(form)).toBe("Question: 2 of 4");
  expect(visible(fieldset(form, 0))).toBe(false);
  expect(textShown(form, "Checks to run")).toBe(true);
  expect(shownFields(form)).toEqual(["Checks to run"]);
  expect(document.activeElement === option(form, "Lint")).toBe(true);
  pick(form, "Tests");

  // Step 3: an empty required field keeps the step and says why.
  next(form);
  expect(stepBar(form)).toBe("Question: 3 of 4");
  expect(textShown(form, "Say what changed.")).toBe(true);
  const notes = textBox(form, "Release notes");
  expect(document.activeElement === notes).toBe(true);
  next(form);
  expect(stepBar(form)).toBe("Question: 3 of 4");
  expect(fieldErrors(notes)).toContain("Required");
  expect(document.activeElement === notes).toBe(true);
  expect(status(form)).toBe("Check the marked answer before going on.");
  type(notes, "Ready");
  flushSync();

  // Back never checks, and every answer waits where it was left.
  back(form);
  expect(stepBar(form)).toBe("Question: 2 of 4");
  expect(status(form)).toBe("");
  expect(isChecked(option(form, "Lint"))).toBe(true);
  expect(isChecked(option(form, "Tests"))).toBe(true);
  back(form);
  expect(stepBar(form)).toBe("Question: 1 of 4");
  expect(isChecked(option(form, "Beta"))).toBe(true);
  expect(document.activeElement === option(form, "Beta")).toBe(true);
  pick(form, "Stable");

  // Enter before the last step goes on and sends nothing.
  form.requestSubmit();
  flushSync();
  expect(stepBar(form)).toBe("Question: 2 of 4");
  form.requestSubmit();
  flushSync();
  expect(stepBar(form)).toBe("Question: 3 of 4");
  expect(textBox(form, "Release notes").value).toBe("Ready");
  next(form);
  expect(h.replies).toEqual([]);

  // The last step sends.
  expect(stepBar(form)).toBe("Question: 4 of 4");
  expect(shownFields(form)).toEqual(["Version"]);
  expect(visible(textBox(form, "Version"))).toBe(true);
  expect(form.querySelector(".interaction-next")).toBeNull();
  expect(find(form, ".interaction-submit").textContent?.trim()).toBe(
    "Send answers",
  );
  type(textBox(form, "Version"), "1.1.0");
  flushSync();
  expect(h.view.hasDraft()).toBe(true);
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual(
    whole.replies.map((reply) => reply.response),
  );
});

test("one at a time, a plain ask shows a question per step without its number; Next checks it, Back keeps the answers, Skip still sends", async () => {
  const NAME: InteractionQuestion = { question: "Name the release?" };
  const CHECKS: InteractionQuestion = {
    question: "Which checks?",
    options: options("lint", "tests", "e2e"),
    multi: true,
  };
  const questions = [BRANCH, NAME, CHECKS];
  const answerAll = (form: HTMLFormElement): void => {
    pick(form, "main");
    type(answerBox(form, 1), "v2");
    pick(form, "lint");
    pick(form, "e2e");
  };
  const whole = mount();
  whole.draw([state(true)], [ask("q1", questions, "Chat about this")]);
  const all = card(whole, "q1");
  answerAll(all);
  submit(all);
  await settle();
  expect(whole.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["main", "v2", "lint, e2e"] },
  ]);

  const h = mount();
  h.chat.setQuestionLayout("steps");
  h.draw([state(true)], [ask("q2", questions, "Chat about this")]);
  const form = card(h, "q2");
  const shown = (): boolean[] =>
    [...form.querySelectorAll(".question")].map(visible);
  expect(stepBar(form)).toBe("Question: 1 of 3");
  expect(shown()).toEqual([true, false, false]);
  expect(form.querySelector(".question-number")).toBeNull();
  expect(visible(find(form, ".interaction-skip"))).toBe(true);

  // Nothing picked: the step stays and focus goes to its options.
  next(form);
  expect(stepBar(form)).toBe("Question: 1 of 3");
  expect(status(form)).toBe("Answer this question before going on.");
  expect(document.activeElement === option(form, "main")).toBe(true);
  pick(form, "main");
  next(form);
  expect(shown()).toEqual([false, true, false]);
  const name = answerBox(form, 1);
  expect(document.activeElement === name).toBe(true);
  next(form);
  expect(stepBar(form)).toBe("Question: 2 of 3");
  expect(fieldErrors(name)).toContain("Write an answer before going on.");
  type(name, "v2");
  // Enter goes on and sends nothing.
  form.requestSubmit();
  flushSync();
  expect(shown()).toEqual([false, false, true]);
  expect(h.replies).toEqual([]);

  back(form);
  expect(answerBox(form, 1).value).toBe("v2");
  back(form);
  expect(isChecked(option(form, "main"))).toBe(true);
  next(form);
  next(form);
  expect(form.querySelector(".interaction-next")).toBeNull();
  pick(form, "lint");
  pick(form, "e2e");
  submit(form);
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual(
    whole.replies.map((reply) => reply.response),
  );

  // Skip answers every question from any step.
  const skip = mount();
  skip.chat.setQuestionLayout("steps");
  skip.draw([state(true)], [ask("q3", questions, "Chat about this")]);
  const skipped = card(skip, "q3");
  pick(skipped, "dev");
  next(skipped);
  find<HTMLButtonElement>(skipped, ".interaction-skip").click();
  await settle();
  expect(skip.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: questions.map(() => "Chat about this") },
  ]);
});

/** A fieldset of two questions, a checkbox group named by its legend and a
 *  text field, then a question outside it. */
const ROLLOUT_FORM = `<form><fieldset><legend>Rollout</legend>
  <label><input type="checkbox" name="regions" value="eu" checked> EU</label>
  <label><input type="checkbox" name="regions" value="us"> US</label>
  <label>Percent <input name="percent" value="10"></label></fieldset>
  <label>Owner <input name="owner" value="ana"></label></form>`;

test("one at a time, a fieldset's legend shows once on every step inside it", () => {
  const h = mount();
  h.chat.setQuestionLayout("steps");
  h.draw(
    [state(true)],
    [
      formAsk(
        "f1",
        {
          question: "Rollout",
          options: options("EU", "US", "Other (type your own)", "Next →"),
          multi: true,
          checked: [0],
        },
        ROLLOUT_FORM,
      ),
    ],
  );
  const form = card(h, "f1");
  const legends = (): (string | null)[] =>
    [...form.querySelectorAll(".ask-legend")]
      .filter(visible)
      .map((node) => node.textContent);
  expect(stepBar(form)).toBe("Question: 1 of 3");
  expect(shownFields(form)).toEqual(["Rollout"]);
  expect(legends()).toEqual(["Rollout"]);
  next(form);
  expect(shownFields(form)).toEqual(["Percent"]);
  expect(legends()).toEqual(["Rollout"]);
  next(form);
  expect(shownFields(form)).toEqual(["Owner"]);
  expect(legends()).toEqual([]);
});

test("one at a time, an ask of one question shows no steps: a lone question still sends on a tap, a form asked at its last field sends as before", async () => {
  const h = mount();
  h.chat.setQuestionLayout("steps");
  h.draw([state(true)], [ask("q1", [BRANCH])]);
  const lone = card(h, "q1");
  expect(stepBar(lone)).toBeUndefined();
  expect(lone.querySelector(".interaction-back")).toBeNull();
  tapOption(lone, "dev").click();
  await settle();
  expect(h.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["dev"] },
  ]);

  const last = mount();
  last.chat.setQuestionLayout("steps");
  last.draw([state(true)], [formAsk("f1", { question: "Version" }, STEP_FORM)]);
  const form = card(last, "f1");
  expect(stepBar(form)).toBeUndefined();
  expect(textShown(form, "Release channel")).toBe(true);
  expect(find(form, ".interaction-submit").textContent?.trim()).toBe(
    "Send answer",
  );
  submit(form);
  await settle();
  expect(last.replies.map((reply) => reply.response)).toEqual([
    {
      kind: "form",
      fields: [{ kind: "text", title: "Version", value: "1.0.0" }],
    },
  ]);
});

test("switching Questions while a card is open lays it out again and keeps its answers; Send shows the step of an answer that went wrong meanwhile", async () => {
  const h = mount();
  h.draw([state(true)], [formAsk("f1", CHANNEL, STEP_FORM)]);
  const form = card(h, "f1");
  pick(form, "Stable");
  type(textBox(form, "Release notes"), "Ready");
  flushSync();
  expect(stepBar(form)).toBeUndefined();
  expect(shownFields(form)).toEqual(RELEASE_TITLES);

  // The queue started reading the setting once the card showed, after the
  // harness subscribed its flush: flush again, as the app does next.
  h.chat.setQuestionLayout("steps");
  flushSync();
  expect(card(h, "f1") === form).toBe(true);
  expect(stepBar(form)).toBe("Question: 1 of 4");
  expect(shownFields(form)).toEqual(["Where the build goes first."]);
  expect(isChecked(option(form, "Stable"))).toBe(true);
  next(form);
  next(form);
  next(form);
  expect(stepBar(form)).toBe("Question: 4 of 4");

  // All at once again: every question shows, as answered.
  h.chat.setQuestionLayout("form");
  flushSync();
  expect(stepBar(form)).toBeUndefined();
  expect(shownFields(form)).toEqual(RELEASE_TITLES);
  expect(textBox(form, "Release notes").value).toBe("Ready");
  type(textBox(form, "Release notes"), "");
  flushSync();

  // One at a time on the last step: Send finds the emptied notes and shows their step.
  h.chat.setQuestionLayout("steps");
  flushSync();
  expect(stepBar(form)).toBe("Question: 4 of 4");
  submit(form);
  expect(h.replies).toEqual([]);
  expect(stepBar(form)).toBe("Question: 3 of 4");
  const notes = textBox(form, "Release notes");
  expect(visible(notes)).toBe(true);
  expect(fieldErrors(notes)).toContain("Required");
  expect(document.activeElement === notes).toBe(true);
  expect(status(form)).toBe("Check the marked answers before sending.");
  type(notes, "Ready again");
  next(form);
  submit(form);
  await settle();
  const response = h.replies[0]?.response;
  expect(
    response?.kind === "form"
      ? response.fields.map((field) =>
          field.kind === "text" ? field.value : field.title,
        )
      : [],
  ).toEqual([
    "Where the build goes first.",
    "Checks to run",
    "Ready again",
    "1.0.0",
  ]);
});

/** The page is about to go: Android closes a backgrounded app this way. */
function leavePage(): void {
  window.dispatchEvent(new Event("pagehide"));
}

test("a form left half filled comes back as it was after the page went, on the question shown, never with its password", async () => {
  const html = STEP_FORM.replace(
    "</form>",
    `<label>Token <input type="password" name="token"></label>
     <booldeck><card name="cache"><p>Clear the cache?</p></card></booldeck></form>`,
  );
  const before = mount();
  before.chat.setQuestionLayout("steps");
  before.draw([state(true)], [formAsk("f1", CHANNEL, html)]);
  const form = card(before, "f1");
  pick(form, "Stable");
  next(form);
  pick(form, "Lint");
  next(form);
  type(textBox(form, "Release notes"), "A long answer");
  type(textBox(form, "Token"), "hunter2");
  flushSync();
  leavePage();
  before.view.dispose();
  expect(JSON.stringify({ ...localStorage })).not.toContain("hunter2");

  const after = mount();
  after.draw([state(true)], [formAsk("f1", CHANNEL, html)]);
  const again = card(after, "f1");
  expect(stepBar(again)).toStartWith("Question: 3 of");
  expect(isChecked(option(again, "Stable"))).toBe(true);
  expect(isChecked(option(again, "Lint"))).toBe(false);
  expect(textBox(again, "Release notes").value).toBe("A long answer");
  expect(textBox(again, "Version").value).toBe("1.0.0");
  expect(textBox(again, "Token").value).toBe("");
  expect(after.view.hasDraft()).toBe(true);

  // Answered, nothing of it is left on the device.
  after.chat.setQuestionLayout("form");
  flushSync();
  submit(again);
  await settle();
  expect(after.replies).toHaveLength(1);
  leavePage();
  expect(localStorage.getItem("omp-remote.ask.drafts")).toBeNull();
});

test("a plain ask left half answered comes back with its picks and own text, and what is sent is what shows", async () => {
  const CHECKS: InteractionQuestion = {
    question: "Which checks?",
    options: options("lint", "tests", "e2e"),
    multi: true,
    checked: [0],
  };
  const NOTE: InteractionQuestion = { question: "Anything else?" };
  const asked = [ask("q1", [BRANCH, CHECKS, NOTE])];
  const before = mount();
  before.draw([state(true)], asked);
  const form = card(before, "q1");
  pick(form, "dev");
  pick(form, "lint");
  pick(form, "e2e");
  type(answerBox(form, 2), "ship it on Friday");
  flushSync();
  leavePage();
  before.view.dispose();

  const after = mount();
  after.draw([state(true)], asked);
  const again = card(after, "q1");
  expect(isChecked(option(again, "dev"))).toBe(true);
  expect(isChecked(option(again, "lint"))).toBe(false);
  expect(isChecked(option(again, "e2e"))).toBe(true);
  expect(answerBox(again, 2).value).toBe("ship it on Friday");
  submit(again);
  await settle();
  expect(after.replies.map((reply) => reply.response)).toEqual([
    { kind: "ask", answers: ["dev", "e2e", "ship it on Friday"] },
  ]);
  expect(localStorage.getItem("omp-remote.ask.drafts")).toBeNull();
});
