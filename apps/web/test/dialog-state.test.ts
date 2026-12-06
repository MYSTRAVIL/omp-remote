import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick } from "svelte";
import { installSessionHistory } from "../src/core/history-nav";
import { type Confirm, confirmDialog } from "./fixtures/confirm";
import { FakeHistory, pressBack } from "./fixtures/fake-history";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const live: Confirm[] = [];
afterEach(() => {
  for (const confirm of live.splice(0)) confirm.destroy();
  flushSync();
  document.body.replaceChildren();
});

function harness() {
  const history = new FakeHistory();
  let overlays = 0;
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const confirm = confirmDialog({
    title: "End session",
    action: "End session",
    onOverlay: (close) => {
      overlays += 1;
      return nav.overlay(close);
    },
  });
  live.push(confirm);
  const opener = document.createElement("button");
  opener.textContent = "Open";
  document.body.append(opener);
  opener.focus();
  return { history, confirm, opener, overlays: () => overlays };
}

/**
 * Lets a first open mount the dialog. Hardpoint mounts a Dialog's layers on
 * its first open and opens them one update later (mountOnFirstOpen).
 */
async function opened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

function dialog(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );
  if (!found) throw new Error(`no button named ${name}`);
  return found;
}

/** Records how a pending answer settled, without awaiting it. */
function track(answer: Promise<boolean>): { value: boolean | undefined } {
  const seen: { value: boolean | undefined } = { value: undefined };
  void answer.then((value) => {
    seen.value = value;
  });
  return seen;
}

test("asking opens the dialog with one history entry; back closes it and answers no", async () => {
  const { history, confirm, opener, overlays } = harness();
  const answer = track(confirm.ask("omp exits on its machine."));
  await opened();
  const open = dialog();
  expect(open?.textContent).toContain("End session");
  expect(open?.textContent).toContain("omp exits on its machine.");
  expect(overlays()).toBe(1);
  expect(history.position()).toBe(1);
  // The safe choice holds focus.
  expect(document.activeElement?.textContent?.trim()).toBe("Cancel");

  pressBack(history);
  flushSync();
  await tick();
  expect(dialog()).toBeNull();
  expect(history.position()).toBe(0);
  expect(answer.value).toBe(false);
  expect(document.activeElement).toBe(opener);
});

test("Escape closes the dialog, pops its entry and answers no", async () => {
  const { history, confirm } = harness();
  const answer = track(confirm.ask("detail"));
  await opened();
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  flushSync();
  history.flush();
  await tick();
  expect(dialog()).toBeNull();
  expect(history.position()).toBe(0);
  expect(answer.value).toBe(false);
});

test("the action answers yes and pops the entry; Cancel and Close answer no", async () => {
  const { history, confirm } = harness();
  const yes = confirm.ask("detail");
  await opened();
  buttonNamed(document.body, "End session").click();
  flushSync();
  history.flush();
  expect(await yes).toBe(true);
  expect(dialog()).toBeNull();
  expect(history.position()).toBe(0);

  const cancelled = confirm.ask("detail");
  await opened();
  buttonNamed(document.body, "Cancel").click();
  flushSync();
  history.flush();
  expect(await cancelled).toBe(false);
  expect(history.position()).toBe(0);

  const closed = confirm.ask("detail");
  await opened();
  buttonNamed(document.body, "Close").click();
  flushSync();
  history.flush();
  expect(await closed).toBe(false);
  expect(dialog()).toBeNull();
  expect(history.position()).toBe(0);
});

test("a newer question answers the open one no and keeps one entry", async () => {
  const { history, confirm, overlays } = harness();
  const first = confirm.ask("first");
  await opened();
  const second = track(confirm.ask("second"));
  flushSync();
  expect(await first).toBe(false);
  expect(dialog()?.textContent).toContain("second");
  expect(overlays()).toBe(1);
  expect(history.position()).toBe(1);
  expect(second.value).toBeUndefined();
});

test("close() from the owner closes the dialog, pops the entry and answers no", async () => {
  const { history, confirm } = harness();
  const answer = confirm.ask("detail");
  await opened();
  confirm.close();
  flushSync();
  history.flush();
  expect(await answer).toBe(false);
  expect(dialog()).toBeNull();
  expect(history.position()).toBe(0);
});
