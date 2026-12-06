import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, mount, tick, unmount } from "svelte";
import HarnessProbe from "./fixtures/HarnessProbe.svelte";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => document.body.replaceChildren());

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!found) throw new Error(`no button named ${name}`);
  return found;
}

test("bun test mounts runes, a Hardpoint Button and a portalled Dialog", async () => {
  const target = document.createElement("div");
  document.body.append(target);
  const probe = mount(HarnessProbe, { target });
  flushSync();
  expect(document.querySelector('[role="dialog"]')).toBeNull();

  buttonNamed(target, "Open probe").click();
  // The flush mounts the Dialog's layers closed; they open one tick later.
  flushSync();
  await tick();
  flushSync();
  expect(target.querySelector('[data-testid="count"]')?.textContent).toBe(
    "Opened 1",
  );
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
  if (!dialog) throw new Error("the dialog did not open");
  // Portalled out of the component's target.
  expect(target.contains(dialog)).toBe(false);
  const labelledBy = dialog.getAttribute("aria-labelledby");
  expect(labelledBy).toBeTruthy();
  expect(document.getElementById(labelledBy ?? "")?.textContent).toBe(
    "Harness probe",
  );

  buttonNamed(dialog, "Done").click();
  flushSync();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  unmount(probe);
});
