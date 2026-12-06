import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync } from "svelte";
import type { PasswordLoginResult, SignInMethods } from "../src/core/auth";
import type { SignInProps } from "../src/ui/shell/sign-in";
import { unregisterDom } from "./fixtures/dom";
import { renderLoginView, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
  // A new tab: the next sign-in screen is a first load again.
  sessionStorage.clear();
});

interface LoginScreen {
  root: HTMLElement;
  /** Absent while the relay offers no password sign-in. */
  password: HTMLInputElement | undefined;
  submit: HTMLButtonElement | undefined;
  /** Absent while no passkey sign-in is on offer here. */
  passkey: HTMLButtonElement | undefined;
  remember: HTMLElement;
  status: HTMLElement;
  /** The "Open your workspace" region, busy while a sign-in runs. */
  panel: HTMLElement;
}

/** The control a `<label>` with this text names. */
function labelled<T extends Element>(
  scope: ParentNode,
  selector: string,
  label: string,
): T | undefined {
  const caption = [...scope.querySelectorAll("label")].find(
    (node) => node.textContent?.trim() === label,
  );
  if (!caption) return undefined;
  return (
    scope.querySelector<T>(`${selector}[id="${caption.htmlFor}"]`) ?? undefined
  );
}

function need<T>(node: T | undefined, what: string): T {
  if (node === undefined) throw new Error(`the sign-in screen has no ${what}`);
  return node;
}

function mount(overrides: Partial<SignInProps> = {}): LoginScreen {
  const root = document.createElement("div");
  document.body.append(root);
  renderLoginView(root, {
    methods: { password: true, passkey: true },
    passkeyAvailable: true,
    onPasswordLogin: async () => ({ ok: true, token: "t" }),
    onPasskeyLogin: async () => true,
    ...overrides,
  });
  flushSync();
  // The buttons on screen by accessible name: aria-label, else their text.
  const buttons = new Map(
    [...root.querySelectorAll("button")].map((node) => [
      node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "",
      node,
    ]),
  );
  // The region named by its heading: busy while a sign-in runs.
  const panel = [
    ...root.querySelectorAll<HTMLElement>("section[aria-labelledby]"),
  ].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === "Open your workspace",
  );
  return {
    root,
    password: labelled<HTMLInputElement>(root, "input", "Password"),
    submit: buttons.get("Sign in"),
    passkey: buttons.get("Continue with passkey"),
    remember: need(
      labelled<HTMLElement>(
        root,
        '[role="checkbox"]',
        "Keep me signed in on this device",
      ),
      "Keep me signed in box",
    ),
    status: need(
      root.querySelector<HTMLElement>('[role="status"]') ?? undefined,
      "status line",
    ),
    panel: need(panel, "sign-in region"),
  };
}

/** Shown to the user: on the screen, and neither it nor any ancestor hidden. */
function shown(node: HTMLElement | undefined): boolean {
  if (node === undefined) return false;
  for (let at: HTMLElement | null = node; at; at = at.parentElement)
    if (at.hidden) return false;
  return true;
}

/** Resolves once the region leaves its busy state, i.e. the action settled. */
function settled(panel: HTMLElement): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (panel.hasAttribute("aria-busy")) return;
    observer.disconnect();
    resolve();
  });
  observer.observe(panel, { attributes: true, attributeFilter: ["aria-busy"] });
  return promise;
}

function typePassword(input: HTMLInputElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

function submit(screen: LoginScreen): void {
  need(
    need(screen.password, "password field").form ?? undefined,
    "form",
  ).requestSubmit();
}

test("the password field shows exactly when the relay offers password sign-in", () => {
  for (const password of [true, false]) {
    const methods: SignInMethods = { password, passkey: true };
    const screen = mount({ methods });
    expect(shown(screen.password)).toBe(password);
    document.body.replaceChildren();
  }
});

test("the passkey button shows only when the relay offers passkeys and this browser can use them", () => {
  const cases = [
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ] as const;
  for (const [offered, available, expected] of cases) {
    const screen = mount({
      methods: { password: true, passkey: offered },
      passkeyAvailable: available,
    });
    expect(shown(screen.passkey)).toBe(expected);
    document.body.replaceChildren();
  }
});

test("the password field is a sign-in password: autofilled as one, not spellchecked", () => {
  const password = need(mount().password, "password field");
  expect(password.autocomplete).toBe("current-password");
  // happy-dom has no `spellcheck` property; browsers read it off the attribute.
  expect(password.getAttribute("spellcheck")).toBe("false");
  expect(password.labels?.[0]?.textContent).toBe("Password");
});

test("signing in passes the password and the remember choice, which starts on", async () => {
  const sent: [string, boolean][] = [];
  const screen = mount({
    onPasswordLogin: async (password, remember) => {
      sent.push([password, remember]);
      return { ok: true, token: "t" };
    },
  });
  const signIn = need(screen.submit, "Sign in button");
  expect(signIn.disabled).toBe(true);
  typePassword(
    need(screen.password, "password field"),
    "correct horse battery",
  );
  expect(signIn.disabled).toBe(false);
  const done = settled(screen.panel);
  submit(screen);
  await done;
  expect(sent).toEqual([["correct horse battery", true]]);
});

test("Keep me signed in turned off signs in for this session only", async () => {
  const sent: boolean[] = [];
  const screen = mount({
    onPasswordLogin: async (_password, remember) => {
      sent.push(remember);
      return { ok: true, token: "t" };
    },
  });
  expect(screen.remember.getAttribute("aria-checked")).toBe("true");
  screen.remember.click();
  flushSync();
  expect(screen.remember.getAttribute("aria-checked")).toBe("false");
  typePassword(need(screen.password, "password field"), "guess");
  const done = settled(screen.panel);
  submit(screen);
  await done;
  expect(sent).toEqual([false]);
});

test("a lockout says how long to wait, and the password stays to retry", async () => {
  const result: PasswordLoginResult = {
    ok: false,
    reason: "throttled",
    retryAfterSec: 32,
  };
  const screen = mount({ onPasswordLogin: async () => result });
  const password = need(screen.password, "password field");
  typePassword(password, "guess");
  const done = settled(screen.panel);
  submit(screen);
  await done;
  expect(screen.status.textContent).toBe(
    "Too many attempts. Try again in 32 s.",
  );
  expect(password.value).toBe("guess");
});

test("a wrong password and a failed request each say so", async () => {
  const wrong = mount({
    onPasswordLogin: async () => ({ ok: false, reason: "wrong-password" }),
  });
  typePassword(need(wrong.password, "password field"), "guess");
  let done = settled(wrong.panel);
  submit(wrong);
  await done;
  expect(wrong.status.textContent).toBe("Wrong password. Try again.");
  document.body.replaceChildren();

  const offline = mount({
    onPasswordLogin: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  typePassword(need(offline.password, "password field"), "guess");
  done = settled(offline.panel);
  submit(offline);
  await done;
  expect(offline.status.textContent).toBe(
    "Couldn't sign in. Check your connection and try again.",
  );
});

test("a passkey sign-in says it waits for the passkey, and says when it failed", async () => {
  const answer = Promise.withResolvers<boolean>();
  const screen = mount({ onPasskeyLogin: () => answer.promise });
  const passkey = need(screen.passkey, "passkey button");
  const done = settled(screen.panel);
  passkey.click();
  flushSync();
  expect(screen.status.textContent).toBe("Waiting for passkey…");
  expect(passkey.disabled).toBe(true);
  answer.resolve(false);
  await done;
  expect(screen.status.textContent).toBe("Sign-in failed.");
  expect(passkey.disabled).toBe(false);
});

test("the status line says why the last sign-in ended, and a new screen replaces the old one", () => {
  const first = mount({
    notice: "You were signed out. Sign in again to continue.",
  });
  expect(first.status.textContent).toBe(
    "You were signed out. Sign in again to continue.",
  );
  renderLoginView(first.root, {
    methods: { password: true, passkey: false },
    passkeyAvailable: false,
    notice: "Your sign-in expired. Sign in again to continue.",
    onPasswordLogin: async () => ({ ok: true, token: "t" }),
    onPasskeyLogin: async () => true,
  });
  flushSync();
  const statuses = first.root.querySelectorAll('[role="status"]');
  expect(statuses).toHaveLength(1);
  expect(statuses[0]?.textContent).toBe(
    "Your sign-in expired. Sign in again to continue.",
  );
});

/** The screen's blocks in Hardpoint's stagger, by their place in it. */
function staggered(root: ParentNode): string[] {
  return [...root.querySelectorAll<HTMLElement>(".hp-enter")].map((node) =>
    node.style.getPropertyValue("--i"),
  );
}

test("the first sign-in screen in a tab staggers its blocks in, in screen order; a later one does not", () => {
  const first = mount();
  const places = staggered(first.root);
  expect(places.length).toBeGreaterThanOrEqual(4);
  expect(places).toEqual(places.map((_, index) => String(index)));
  // The sign-in region enters too, not only the story beside it.
  expect(first.panel.querySelector(".hp-enter")).not.toBeNull();

  renderLoginView(first.root, {
    methods: { password: true, passkey: false },
    passkeyAvailable: false,
    notice: "Your sign-in expired. Sign in again to continue.",
    onPasswordLogin: async () => ({ ok: true, token: "t" }),
    onPasskeyLogin: async () => true,
  });
  flushSync();
  expect(staggered(first.root)).toEqual([]);
});
