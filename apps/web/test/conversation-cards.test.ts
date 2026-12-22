import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync } from "svelte";
import type { MessageEntry, ToolEntry } from "../src/core/transcript";
import {
  mountThinking,
  mountToolCard,
  mountToolGroup,
} from "./fixtures/islands.svelte";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
/** Unmounts what a test mounted. */
const teardown: (() => void)[] = [];
afterEach(() => {
  for (const destroy of teardown.splice(0)) destroy();
  document.body.replaceChildren();
});

function thinking(text: string, streaming: boolean, at?: number): MessageEntry {
  return {
    kind: "message",
    msgId: "t1",
    role: "thinking",
    text,
    streaming,
    at,
  };
}

function tool(callId: string, status: string, done = true): ToolEntry {
  return {
    kind: "tool",
    callId,
    name: "bash",
    status,
    preview: "",
    title: `cmd ${callId}`,
    done,
  };
}

test("a thinking row shows its markdown under a thinking summary, streaming until it ends", () => {
  let toggles = 0;
  const row = mountThinking({
    entry: thinking("let **me** think", true),
    ended: false,
    timestamps: false,
    timeFormat: "system",
    open: true,
    onToggle: () => {
      toggles += 1;
    },
    onOverlay: () => ({ dismiss() {} }),
  });
  teardown.push(row.destroy);
  document.body.append(row.node);
  expect(row.node.classList.contains("message-thinking")).toBe(true);
  expect(row.node.classList.contains("streaming")).toBe(true);
  expect(row.node.querySelector("summary .role-label")?.textContent).toBe(
    "thinking",
  );
  const text = row.node.querySelector(".text.hp-prose");
  expect(text?.querySelector("strong")?.textContent).toBe("me");

  // The session ended mid-stream: the row no longer streams.
  row.props.ended = true;
  flushSync();
  expect(row.node.classList.contains("streaming")).toBe(false);

  // The reader closes it from its summary.
  row.node.querySelector("summary")?.click();
  expect(toggles).toBe(1);
  expect(row.node.open).toBe(false);
  expect(row.props.open).toBe(false);
});

test("a thinking row shows its host time only while timestamps are on", () => {
  const at = Date.UTC(2026, 10, 12, 9, 30);
  const row = mountThinking({
    entry: thinking("hmm", false),
    ended: false,
    timestamps: true,
    timeFormat: "system",
    open: false,
    onToggle: () => {},
    onOverlay: () => ({ dismiss() {} }),
  });
  teardown.push(row.destroy);
  document.body.append(row.node);
  // No time is known yet.
  expect(row.node.querySelector("time") === null).toBe(true);
  row.props.entry = thinking("hmm", false, at);
  flushSync();
  const time = row.node.querySelector("time");
  expect(time?.getAttribute("datetime")).toBe(new Date(at).toISOString());
  expect(time?.hidden).toBe(false);
  row.props.timestamps = false;
  flushSync();
  expect(time?.hidden).toBe(true);
});

test("a group line counts its calls, shows the latest, and says how many failed", () => {
  let toggles = 0;
  const body = document.createElement("p");
  body.textContent = "the run";
  const group = mountToolGroup({
    tools: [tool("a", "done"), tool("b", "error"), tool("c", "running", false)],
    open: false,
    onToggle: () => {
      toggles += 1;
    },
  });
  teardown.push(group.destroy);
  group.body.append(body);
  document.body.append(group.node);
  const node = group.node;
  expect(node.open).toBe(false);
  expect(node.querySelector(".tool-name")?.textContent).toBe("3 tool calls");
  expect(node.querySelector(".tool-detail")?.textContent).toBe("bash cmd c");
  const failed = node.querySelector<HTMLElement>(".tool-group-failed");
  expect(failed?.hidden).toBe(false);
  expect(failed?.textContent).toBe("1 failed");
  expect(node.classList.contains("failed")).toBe(true);
  expect(node.classList.contains("done")).toBe(false);
  // The owner's nodes show in the group's body.
  expect(node.querySelector(".tool-group-body")?.textContent).toBe("the run");

  group.props.tools = [tool("a", "done"), tool("b", "done")];
  flushSync();
  expect(node.querySelector(".tool-name")?.textContent).toBe("2 tool calls");
  expect(failed?.hidden).toBe(true);
  expect(node.classList.contains("failed")).toBe(false);
  expect(node.classList.contains("done")).toBe(true);

  node.querySelector("summary")?.click();
  expect(toggles).toBe(1);
  expect(node.open).toBe(true);
  expect(group.props.open).toBe(true);
});

test("a card shows its status as an icon named by the status, for every status", () => {
  const card = mountToolCard({
    entry: tool("a", "running", false),
    open: false,
    onToggle: () => {},
    onFetchOutput: () => {},
  });
  teardown.push(card.destroy);
  document.body.append(card.node);
  const status = (): Element | null => card.node.querySelector(".tool-status");
  const expectStatus = (kind: string, name: string): void => {
    const node = status();
    expect(node?.classList.contains(kind)).toBe(true);
    expect(node?.getAttribute("role")).toBe("img");
    expect(node?.getAttribute("aria-label")).toBe(name);
    expect(node?.getAttribute("title")).toBe(name);
    expect(node?.textContent?.trim()).toBe("");
    expect(node?.querySelector("svg path")?.getAttribute("d")).toBeTruthy();
  };
  expectStatus("running", "running");
  // Before the host's first status a running call still reads "running".
  card.props.entry = tool("a", "", false);
  flushSync();
  expectStatus("running", "running");
  const paths = new Set<string | null | undefined>();
  for (const [kind, name] of [
    ["done", "done"],
    ["failed", "error"],
    ["interrupted", "interrupted"],
    ["other", "warning"],
  ] as const) {
    card.props.entry = tool("a", name);
    flushSync();
    expectStatus(kind, name);
    paths.add(status()?.querySelector("path")?.getAttribute("d"));
  }
  // Each kind has its own glyph.
  expect(paths.size).toBe(4);
});

test("a long tool name keeps the status icon in its slot", () => {
  const entry = {
    ...tool("a", "done"),
    name: "mcp__browserfallback_browser_wait_for",
  };
  const card = mountToolCard({
    entry,
    open: false,
    onToggle: () => {},
    onFetchOutput: () => {},
  });
  teardown.push(card.destroy);
  document.body.append(card.node);
  const name = card.node.querySelector(".tool-name");
  expect(name?.textContent).toBe(entry.name);
  expect(name?.getAttribute("title")).toBe(entry.name);
  expect(card.node.querySelectorAll(".tool-status").length).toBe(1);
});
