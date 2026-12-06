import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, mount, unmount } from "svelte";
import { islandProps } from "../src/ui/island-props.svelte";
import TrackerProbe from "./fixtures/TrackerProbe.svelte";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
afterEach(() => document.body.replaceChildren());

/** A core/-style object: plain state plus synchronous listeners. */
class FakeSource {
  value = "first";
  readonly listeners = new Set<() => void>();
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(value: string): void {
    this.value = value;
    for (const listener of this.listeners) listener();
  }
}

function text(target: Element, id: string): string | undefined {
  return (
    target.querySelector(`[data-testid="${id}"]`)?.textContent ?? undefined
  );
}

test("a read through tracker() follows the source and unsubscribes on unmount", () => {
  const source = new FakeSource();
  const target = document.createElement("div");
  document.body.append(target);
  const probe = mount(TrackerProbe, {
    target,
    props: { source, read: true, label: "probe" },
  });
  flushSync();
  expect(text(target, "value")).toBe("first");
  expect(source.listeners.size).toBe(1);

  source.emit("second");
  flushSync();
  expect(text(target, "value")).toBe("second");

  unmount(probe);
  flushSync();
  expect(source.listeners.size).toBe(0);
});

test("a component that never reads holds no subscription", () => {
  const source = new FakeSource();
  const target = document.createElement("div");
  document.body.append(target);
  const probe = mount(TrackerProbe, {
    target,
    props: { source, read: false, label: "probe" },
  });
  flushSync();
  expect(source.listeners.size).toBe(0);
  unmount(probe);
});

test("islandProps lets a hand-built owner change an island's props", () => {
  const source = new FakeSource();
  const target = document.createElement("div");
  document.body.append(target);
  const props = islandProps({ source, read: true, label: "before" });
  const probe = mount(TrackerProbe, { target, props });
  flushSync();
  expect(text(target, "label")).toBe("before");

  props.label = "after";
  props.read = false;
  flushSync();
  expect(text(target, "label")).toBe("after");
  expect(text(target, "value")).toBeUndefined();
  // Nothing reads the source any more.
  expect(source.listeners.size).toBe(0);
  unmount(probe);
});
