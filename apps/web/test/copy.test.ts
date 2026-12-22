import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, unmount } from "svelte";
import { mountMessages, statusText } from "./app-messages";
import { type MarkdownIsland, mountMarkdown } from "./fixtures/islands.svelte";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the crypto/WebSocket-based suites in the same process.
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
afterEach(() => {
  // Drop the stub: navigator's own Clipboard shows through again.
  Reflect.deleteProperty(navigator, "clipboard");
  for (const island of islands.splice(0)) void unmount(island);
  messages?.end();
  messages = undefined;
  document.body.replaceChildren();
});

const islands: MarkdownIsland[] = [];

/** `md` rendered by the Markdown island into a detached `.hp-prose` box. */
function renderMarkdown(md: string): HTMLElement {
  const host = document.createElement("div");
  host.className = "hp-prose";
  islands.push(
    mountMarkdown(host, { text: md, onOverlay: () => ({ dismiss() {} }) }),
  );
  return host;
}

/** The toast and notice dock, while a test shows what `copyText` says. */
let messages: { end(): void } | undefined;

/** A clipboard whose writes the test records and settles. */
function stubClipboard(): {
  writes: string[];
  pending: PromiseWithResolvers<void>[];
} {
  const writes: string[] = [];
  const pending: PromiseWithResolvers<void>[] = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText(text: string): Promise<void> {
        writes.push(text);
        const write = Promise.withResolvers<void>();
        pending.push(write);
        return write.promise;
      },
    },
  });
  return { writes, pending };
}

/** A plain-HTTP origin: no Clipboard API at all. */
function noClipboard(): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
}

/** Let `copyText` see its write settle and say so. */
async function settled(write: Promise<void>): Promise<void> {
  await write.catch(() => {});
  await Promise.resolve();
  await Promise.resolve();
  flushSync();
}

test("a code block's Copy writes its exact source", () => {
  const clip = stubClipboard();
  const source = '  <div class="x">&amp;</div>\n\tlast line  ';
  const host = renderMarkdown(`\`\`\`html\n${source}\n\`\`\``);
  const copy = host.querySelector<HTMLButtonElement>(
    ".hp-prose-code button.hp-prose-copy",
  );
  expect(copy?.getAttribute("aria-label")).toBe("Copy code");
  expect(host.querySelector(".hp-prose-code pre code")?.textContent).toBe(
    source,
  );
  copy?.click();
  expect(clip.writes).toEqual([source]);
});

test("a code block's Copy sits beside its pre, which takes focus to scroll", () => {
  stubClipboard();
  const host = renderMarkdown("```\nx\n```");
  const block = host.querySelector(".hp-prose-code");
  const pre = block?.querySelector("pre");
  expect(pre?.parentElement === block).toBe(true);
  expect(pre?.getAttribute("tabindex")).toBe("0");
  const copy = block?.querySelector("button.hp-prose-copy");
  expect(copy?.parentElement === block).toBe(true);
  expect(pre?.contains(copy ?? null)).toBe(false);
});

test("a rejected write never says Copied", async () => {
  messages = mountMessages();
  const clip = stubClipboard();
  const host = renderMarkdown("```\nx\n```");
  host.querySelector<HTMLButtonElement>("button.hp-prose-copy")?.click();
  const write = clip.pending[0];
  if (!write) throw new Error("no write");
  write.reject(new Error("denied"));
  await settled(write.promise);
  expect(statusText()).not.toContain("Copied");
  expect(statusText()).toBe("Could not copy");

  // A later copy that works says Copied, and the failure no longer applies.
  host.querySelector<HTMLButtonElement>("button.hp-prose-copy")?.click();
  const next = clip.pending[1];
  if (!next) throw new Error("no second write");
  next.resolve();
  await settled(next.promise);
  expect(statusText()).toBe("Copied");
});

test("without the Clipboard API there is no copy control at all", () => {
  noClipboard();
  const host = renderMarkdown("```\nx\n```");
  expect(host.querySelector("button") === null).toBe(true);
  expect(host.querySelector("pre code")?.textContent).toBe("x");
  expect(host.querySelector("pre code")?.textContent).toBe("x");
  expect(host.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
});
