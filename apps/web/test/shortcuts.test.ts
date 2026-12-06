import { expect, test } from "bun:test";
import {
  type ShortcutKey,
  shortcutFor,
  stepSession,
} from "../src/ui/shell/shortcuts";

const press = (key: string, mods: Partial<ShortcutKey> = {}): ShortcutKey => ({
  key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

test("Ctrl+F and Ctrl+K are the app's elsewhere, Cmd on an Apple keyboard; Alt+Up and Alt+Down step sessions; other chords are not", () => {
  expect(shortcutFor(press("f", { ctrlKey: true }), false)).toBe("search");
  expect(shortcutFor(press("K", { ctrlKey: true }), false)).toBe("composer");
  expect(shortcutFor(press("f", { metaKey: true }), true)).toBe("search");
  // On an Apple keyboard Ctrl+F is a caret move, elsewhere Cmd is no command.
  expect(shortcutFor(press("f", { ctrlKey: true }), true)).toBeUndefined();
  expect(shortcutFor(press("f", { metaKey: true }), false)).toBeUndefined();
  // Ctrl+Shift+F, Ctrl+Alt+K and plain letters belong to someone else.
  expect(
    shortcutFor(press("F", { ctrlKey: true, shiftKey: true }), false),
  ).toBeUndefined();
  expect(
    shortcutFor(press("k", { ctrlKey: true, altKey: true }), false),
  ).toBeUndefined();
  expect(shortcutFor(press("f"), false)).toBeUndefined();

  expect(shortcutFor(press("ArrowUp", { altKey: true }), false)).toBe(
    "previous",
  );
  expect(shortcutFor(press("ArrowDown", { altKey: true }), true)).toBe("next");
  expect(shortcutFor(press("ArrowDown"), false)).toBeUndefined();
  expect(
    shortcutFor(press("ArrowDown", { altKey: true, shiftKey: true }), false),
  ).toBeUndefined();
});

test("stepping sessions follows the list, stops at its ends, and with none open starts from the top or the bottom", () => {
  const order = ["a", "b", "c"];
  expect(stepSession(order, "b", 1)).toBe("c");
  expect(stepSession(order, "b", -1)).toBe("a");
  expect(stepSession(order, "c", 1)).toBeUndefined();
  expect(stepSession(order, "a", -1)).toBeUndefined();
  expect(stepSession(order, undefined, 1)).toBe("a");
  expect(stepSession(order, undefined, -1)).toBe("c");
  // The open session is filtered out of the list: start from its ends too.
  expect(stepSession(order, "z", 1)).toBe("a");
  expect(stepSession([], undefined, 1)).toBeUndefined();
});
