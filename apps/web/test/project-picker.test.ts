import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick, unmount } from "svelte";
import type { KnownProject } from "../src/core/launch-preferences";
import type {
  ProjectPickerControls,
  ProjectPickerProps,
} from "../src/ui/dialogs/project-pick";
import { mountProjectPicker } from "../src/ui/dialogs/project-picker-island";
import { islandProps } from "../src/ui/island-props.svelte";

// The picker on its own, outside New session: its popup portals to the body.

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const live: ProjectPickerControls[] = [];
afterEach(() => {
  for (const picker of live.splice(0)) void unmount(picker);
  flushSync();
  document.body.replaceChildren();
});

function project(cwd: string): KnownProject {
  return { cwd, project: cwd.split("/").pop() ?? cwd };
}

function mountPicker(projects: KnownProject[], chosen: string) {
  const picked: { cwd: string; open: boolean }[] = [];
  const target = document.createElement("div");
  document.body.append(target);
  const props = islandProps<ProjectPickerProps>({
    projects,
    chosen,
    typed: "",
    onPick: (cwd) => picked.push({ cwd, open: picker.isOpen() }),
    onHide: (dropped) => {
      props.projects = props.projects.filter(
        (item) => item.cwd !== dropped.cwd,
      );
    },
    onRemove: () => {},
    onOverlay: () => ({ dismiss: () => {} }),
  });
  const picker = mountProjectPicker(target, props);
  live.push(picker);
  flushSync();
  const trigger = target.querySelector<HTMLButtonElement>(
    "button[aria-haspopup]",
  );
  if (!trigger) throw new Error("no picker button");
  return { props, picker, picked, trigger };
}

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

const nameOf = (node: Element): string =>
  node.getAttribute("aria-label") ?? node.textContent?.trim() ?? "";

/** The open popup, or null. */
function popup(): HTMLElement | null {
  flushSync();
  return document.querySelector<HTMLElement>('[role="dialog"]');
}

/**
 * Opens the popup. A Dialog mounts its layers on its first open and opens them
 * one update later (Hardpoint's mountOnFirstOpen), so wait two ticks.
 */
async function openPopup(trigger: HTMLButtonElement): Promise<HTMLElement> {
  trigger.click();
  await tick();
  await tick();
  const open = popup();
  if (!open) throw new Error("the popup did not open");
  return open;
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  flushSync();
  const match = [...scope.querySelectorAll("button")].find(
    (node) => visible(node) && nameOf(node) === name,
  );
  if (!match) throw new Error(`no visible button named "${name}"`);
  return match;
}

/** The visible rows, as read out. */
function rows(scope: ParentNode): string[] {
  flushSync();
  return [...scope.querySelectorAll("button[aria-current]")]
    .filter(visible)
    .map(nameOf);
}

function typeInto(input: HTMLInputElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
}

/** Seven plain projects and a repo with two worktrees: eight, so a search box. */
const LONG = [
  ...["alpha", "beta", "gamma", "delta", "eps", "zeta"].map((name) =>
    project(`/p/${name}`),
  ),
  project("/src/omp/.worktrees/web"),
  project("/src/omp/.worktrees/api"),
];

test("a list of eight gets a search box: it opens focused, finds folded worktrees, says when nothing matches and is empty again on the next open", async () => {
  const { trigger } = mountPicker(LONG, "/p/alpha");
  let list = await openPopup(trigger);
  const search = list.querySelector<HTMLInputElement>('input[type="search"]');
  if (!search) throw new Error("no search box");
  expect(search.labels?.[0]?.textContent).toBe("Search projects");
  expect(document.activeElement).toBe(search);
  // Folded: the repo's worktrees are not rows yet.
  expect(rows(list)).not.toContain(
    "web, worktree of omp · /src/omp/.worktrees/web",
  );

  typeInto(search, "web");
  expect(rows(list)).toEqual([
    "web, worktree of omp · /src/omp/.worktrees/web",
    "Custom directory…",
  ]);
  typeInto(search, "nothing here ");
  expect(rows(list)).toEqual(["Custom directory…"]);
  expect(list.textContent).toContain('No project matches "nothing here"');

  buttonNamed(list, "Close project list").click();
  expect(popup()).toBeNull();
  list = await openPopup(trigger);
  expect(
    list.querySelector<HTMLInputElement>('input[type="search"]')?.value,
  ).toBe("");
  expect(rows(list)).toHaveLength(7);
});

test("a shorter list has no search box", async () => {
  const { trigger } = mountPicker(LONG.slice(1), "/p/beta");
  const list = await openPopup(trigger);
  expect(list.querySelector("input")).toBeNull();
  expect(document.activeElement).toBe(buttonNamed(list, "beta · /p/beta"));
});

test("opening unfolds the chosen worktree's repo and starts on its row; Manage is off again on each open and focus returns to the button", async () => {
  const { trigger } = mountPicker(
    [project("/src/omp"), ...LONG.slice(6)],
    "/src/omp/.worktrees/web",
  );
  expect(trigger.textContent?.trim()).toBe("ompweb/src/omp/.worktrees/web");
  let list = await openPopup(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(
    buttonNamed(list, "omp: 2 worktrees").getAttribute("aria-expanded"),
  ).toBe("true");
  const row = buttonNamed(
    list,
    "web, worktree of omp · /src/omp/.worktrees/web",
  );
  expect(document.activeElement).toBe(row);
  expect(row.getAttribute("aria-current")).toBe("true");

  const manage = buttonNamed(list, "Manage");
  manage.click();
  flushSync();
  expect(manage.getAttribute("aria-pressed")).toBe("true");
  expect(manage.textContent?.trim()).toBe("Done");
  expect(buttonNamed(list, "Hide omp").title).toBe(
    "Hide it from this list. Unhide it in Settings > Projects.",
  );
  buttonNamed(list, "Close project list").click();
  expect(popup()).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);

  list = await openPopup(trigger);
  expect(buttonNamed(list, "Manage").getAttribute("aria-pressed")).toBe(
    "false",
  );
  expect(() => buttonNamed(list, "Hide omp")).toThrow();
});

test("a pick closes the popup before the host hears of it; the button names the choice, or the typed path for Custom directory", async () => {
  const { props, picked, trigger } = mountPicker(LONG.slice(0, 2), "/p/alpha");
  expect(trigger.textContent?.trim()).toBe("alpha/p/alpha");
  buttonNamed(await openPopup(trigger), "beta · /p/beta").click();
  expect(picked).toEqual([{ cwd: "/p/beta", open: false }]);
  expect(popup()).toBeNull();

  buttonNamed(await openPopup(trigger), "Custom directory…").click();
  expect(picked.at(-1)).toEqual({ cwd: "", open: false });
  props.chosen = "";
  flushSync();
  expect(trigger.textContent?.trim()).toBe("Custom directoryType a path below");
  props.typed = " /srv/x ";
  flushSync();
  expect(trigger.textContent?.trim()).toBe("Custom directory/srv/x");
});

test("after the host drops a row, focusRow focuses the same action on another, and says when a row is not drawn", async () => {
  const { picker, trigger } = mountPicker(LONG.slice(0, 3), "/p/alpha");
  const list = await openPopup(trigger);
  buttonNamed(list, "Manage").click();
  buttonNamed(list, "Hide beta").click();
  expect(picker.focusRow("/p/gamma", "hide")).toBe(true);
  expect(document.activeElement).toBe(buttonNamed(list, "Hide gamma"));
  expect(picker.focusRow("/p/beta", "hide")).toBe(false);
  expect(picker.focusRow("/p/gamma", "remove")).toBe(true);
  expect(nameOf(document.activeElement ?? document.body)).toBe(
    "Remove gamma from this device's list",
  );
});

test("a redraw keeps focus on the focused row", async () => {
  const { props, trigger } = mountPicker(LONG.slice(1, 3), "/p/beta");
  const list = await openPopup(trigger);
  const gamma = buttonNamed(list, "gamma · /p/gamma");
  gamma.focus();
  props.projects = [project("/p/aa"), ...props.projects, project("/p/zz")];
  props.chosen = "/p/gamma";
  flushSync();
  expect(rows(list)).toEqual([
    "aa · /p/aa",
    "beta · /p/beta",
    "gamma · /p/gamma",
    "zz · /p/zz",
    "Custom directory…",
  ]);
  expect(document.activeElement).toBe(gamma);
  expect(gamma.getAttribute("aria-current")).toBe("true");
});

test("disabled turns off the button and every control in the popup", async () => {
  const { props, trigger } = mountPicker(LONG, "/p/alpha");
  const list = await openPopup(trigger);
  buttonNamed(list, "Manage").click();
  props.disabled = true;
  flushSync();
  expect(trigger.disabled).toBe(true);
  const controls = [...list.querySelectorAll("button, input")].filter(
    (node) => nameOf(node) !== "Close project list",
  );
  expect(controls.length).toBeGreaterThan(10);
  expect(
    controls.every(
      (node) =>
        (node instanceof HTMLButtonElement ||
          node instanceof HTMLInputElement) &&
        node.disabled,
    ),
  ).toBe(true);
});
