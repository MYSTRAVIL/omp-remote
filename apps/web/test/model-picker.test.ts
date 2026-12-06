import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { CatalogModel } from "@omp-remote/protocol";
import { flushSync, mount, unmount } from "svelte";
import ModelPicker from "../src/ui/dialogs/ModelPicker.svelte";
import type {
  ModelPick,
  ModelPickerControls,
  ModelPickerProps,
} from "../src/ui/dialogs/model-pick";
import { islandProps } from "../src/ui/island-props.svelte";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const mounted: ModelPickerControls[] = [];
afterEach(() => {
  for (const instance of mounted.splice(0)) void unmount(instance);
  document.body.replaceChildren();
});

function models(count: number): CatalogModel[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `vendor-${index % 2}/model-${index}`,
    name: index === 3 ? "Opus" : `Model ${index}`,
    provider: `vendor-${index % 2}`,
    efforts: [],
    acceptsImages: index !== 4,
  }));
}

function picker(
  count: number,
  props: Partial<ModelPickerProps> = {},
): {
  node: HTMLElement;
  picker: ModelPickerControls;
  props: ModelPickerProps;
  picks: ModelPick[];
} {
  const picks: ModelPick[] = [];
  const node = document.createElement("div");
  document.body.append(node);
  const island = islandProps<ModelPickerProps>({
    heading: "h2",
    rootTitle: "Model",
    effort: false,
    catalog: { models: models(count), roles: [] },
    onPick: (pick) => {
      picks.push(pick);
    },
    ...props,
  });
  // tsc types .svelte imports through svelte.d.ts, which knows no exports.
  const instance = mount(ModelPicker, {
    target: node,
    props: island,
  }) as unknown as ModelPickerControls;
  mounted.push(instance);
  flushSync();
  return { node, picker: instance, props: island, picks };
}

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

const nameOf = (node: Element): string =>
  node.getAttribute("aria-label") ?? node.textContent ?? "";

/** A visible button whose name starts with `name`, e.g. "Models" and its current value. */
function buttonStarting(root: ParentNode, name: string): HTMLButtonElement {
  const match = [...root.querySelectorAll("button")].find(
    (node) => visible(node) && nameOf(node).startsWith(name),
  );
  if (!match) throw new Error(`no visible button starting "${name}"`);
  return match;
}

function openModels(root: HTMLElement): void {
  buttonStarting(root, "Models").click();
  flushSync();
}

/** The rows of the list on screen, as read out (not Back, not the search's Clear). */
const options = (root: HTMLElement) =>
  [...root.querySelectorAll("button")]
    .filter(
      (node) =>
        visible(node) && nameOf(node) !== "Back" && nameOf(node) !== "Clear",
    )
    .map((node) => node.textContent ?? "");

/** The models search: a searchbox named by its (visually hidden) label. */
function searchBox(root: HTMLElement): HTMLInputElement {
  const box = root.querySelector<HTMLInputElement>('input[type="search"]');
  const label = box && root.querySelector(`label[for="${box.id}"]`);
  if (!box || label?.textContent?.trim() !== "Search models")
    throw new Error("no search box");
  return box;
}

function search(box: HTMLInputElement, text: string): void {
  box.value = text;
  box.dispatchEvent(new Event("input"));
  flushSync();
}

const title = (root: HTMLElement) => root.querySelector("h2")?.textContent;

test("a long Models list has a search box that narrows it by name or provider", () => {
  const { node, picks } = picker(10);
  openModels(node);
  const filter = searchBox(node);
  expect(visible(filter)).toBe(true);
  expect(options(node)).toHaveLength(10);

  search(filter, "opus");
  expect(options(node)).toEqual(["Opus"]);
  // Providers group the rows, so a heading with no match is gone too.
  expect(node.querySelectorAll("h3")).toHaveLength(1);

  search(filter, "vendor-0");
  expect(options(node)).toHaveLength(5);

  search(filter, "zzz");
  expect(options(node)).toEqual([]);
  expect(node.textContent).toContain('No model matches "zzz"');

  search(filter, "opus");
  buttonStarting(node, "Opus").click();
  expect(picks.map((pick) => pick.kind)).toEqual(["model"]);
});

test("a short Models list needs no search box, and leaving the list clears the search", () => {
  const short = picker(3);
  openModels(short.node);
  expect(visible(searchBox(short.node))).toBe(false);

  const long = picker(10);
  openModels(long.node);
  const filter = searchBox(long.node);
  search(filter, "opus");
  long.picker.reset();
  openModels(long.node);
  expect(filter.value).toBe("");
  expect(options(long.node)).toHaveLength(10);
});

test("a model without image input is marked in the list", () => {
  const { node } = picker(5);
  openModels(node);
  const marked = [...node.querySelectorAll("button")].filter((row) =>
    row.textContent?.includes("Text only"),
  );
  expect(marked).toHaveLength(1);
  expect(marked[0]?.textContent).toContain("Model 4");
});

test("a new catalog shows on the next reset, redraw or move; the list on screen stays as drawn", () => {
  const { node, picker: view, props } = picker(3);
  openModels(node);
  expect(options(node)).toHaveLength(3);

  props.catalog = { models: models(5), roles: [] };
  flushSync();
  expect(options(node)).toHaveLength(3);
  view.render();
  flushSync();
  expect(options(node)).toHaveLength(5);

  props.catalog = { models: models(2), roles: [] };
  buttonStarting(node, "Back").click();
  openModels(node);
  expect(options(node)).toHaveLength(2);

  props.catalog = {
    models: models(4),
    roles: [],
    currentId: "vendor-1/model-3",
  };
  view.reset();
  expect(nameOf(buttonStarting(node, "Models"))).toBe("ModelsOpus");
});

test("a list drawn from an empty catalog shows a new one at once: it has no rows to move", () => {
  const { node, props } = picker(0);
  openModels(node);
  expect(node.textContent).toContain("No models available");

  props.catalog = { models: models(3), roles: [] };
  flushSync();
  expect(options(node)).toHaveLength(3);
});

test("lists are titled by name, mark the current row, and focus follows a move and Back", () => {
  const { node } = picker(4, {
    defaultLabel: "Host default",
    catalog: {
      models: models(4),
      roles: [
        { role: "task", modelId: "vendor-1/model-3", modelName: "Opus" },
        { role: "plan", modelId: "vendor-0/model-0" },
      ],
      currentId: "vendor-1/model-3",
    },
  });
  const root = node.firstElementChild;
  if (!(root instanceof HTMLElement)) throw new Error("no picker");
  expect(root.dataset.view).toBe("root");
  expect(title(node)).toBe("Model");
  // At the root, Back is hidden and the default row is not the current choice.
  expect(options(node)).toEqual([
    "Host default",
    "Roles2 configured",
    "ModelsOpus",
  ]);
  expect(
    buttonStarting(node, "Host default").hasAttribute("aria-current"),
  ).toBe(false);

  const roles = buttonStarting(node, "Roles");
  roles.focus();
  roles.click();
  expect(root.dataset.view).toBe("roles");
  expect(title(node)).toBe("Roles");
  expect(options(node)).toEqual(["taskOpus", "planvendor-0/model-0"]);
  const current = buttonStarting(node, "task");
  expect(current.getAttribute("aria-current")).toBe("true");
  expect(document.activeElement).toBe(current);

  buttonStarting(node, "Back").click();
  expect(root.dataset.view).toBe("root");
  expect(title(node)).toBe("Model");
  expect(document.activeElement).toBe(buttonStarting(node, "Roles"));
});

test("Effort is offered only when asked for, from the current model's own levels", () => {
  const plain = picker(2);
  expect(() => buttonStarting(plain.node, "Effort")).toThrow();

  const catalog = {
    models: [{ id: "a/b", name: "B", provider: "a", efforts: ["low", "high"] }],
    roles: [],
    currentId: "a/b",
    currentEffort: "high",
  };
  const live = picker(0, { effort: true, catalog });
  expect(nameOf(buttonStarting(live.node, "Effort"))).toBe("Efforthigh");
  buttonStarting(live.node, "Effort").click();
  expect(options(live.node)).toEqual(["low", "high"]);
  const high = buttonStarting(live.node, "high");
  expect(high.getAttribute("aria-current")).toBe("true");
  high.click();
  expect(live.picks).toEqual([{ kind: "effort", level: "high" }]);
});
