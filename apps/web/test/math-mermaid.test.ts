import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Token } from "marked";
import { flushSync, unmount } from "svelte";
import { markdown } from "../src/ui/conversation/markdown";
import { type MathToken, isMath } from "../src/ui/conversation/math";
import { islandProps } from "../src/ui/island-props.svelte";
import {
  type MarkdownIsland,
  type MarkdownProps,
  mountMarkdown,
} from "./fixtures/islands.svelte";

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const islands: MarkdownIsland[] = [];
afterEach(() => {
  for (const island of islands.splice(0)) void unmount(island);
  flushSync();
});

/** Every formula of `md`, as [TeX, on its own line]. */
function formulas(md: string): [string, boolean][] {
  const found: MathToken[] = [];
  markdown.walkTokens(markdown.lexer(md), (token: Token) => {
    if (isMath(token)) found.push(token);
  });
  return found.map((token) => [token.text, token.display]);
}

test("math is found by its delimiters, inline and on its own lines", () => {
  expect(formulas("so $a_b + c_d$ and \\(x^2\\) hold")).toEqual([
    ["a_b + c_d", false],
    ["x^2", false],
  ]);
  expect(formulas("before\n\n$$\na \\\\\n\nb\n$$\n\nafter")).toEqual([
    ["a \\\\\n\nb", true],
  ]);
  expect(formulas("\\[\nE = mc^2\n\\]")).toEqual([["E = mc^2", true]]);
  expect(formulas("\\begin{align*}\na &= b\n\\end{align*}\nafter")).toEqual([
    ["\\begin{align*}\na &= b\n\\end{align*}", true],
  ]);
  expect(formulas("- item $x$\n\n| $y$ |\n| --- |\n| $z$ |")).toEqual([
    ["x", false],
    ["y", false],
    ["z", false],
  ]);
});

test("money, escaped dollars, code and an unclosed formula stay text", () => {
  expect(formulas("from $5 to $10")).toEqual([]);
  expect(formulas("\\$x\\$ is literal")).toEqual([]);
  expect(formulas("`$x$` and $HOME/bin")).toEqual([]);
  expect(formulas("```sh\necho $a$\n```")).toEqual([]);
  expect(formulas("streaming $x + ")).toEqual([]);
  expect(formulas("\\begin{itemize}\n\\item a\n\\end{itemize}")).toEqual([]);
});

/** `md` drawn, once `selector` matches. */
async function drawn(
  md: string,
  selector: string,
): Promise<{ host: HTMLElement; props: MarkdownProps }> {
  const host = document.createElement("div");
  host.className = "hp-prose";
  const props = islandProps<MarkdownProps>({
    text: md,
    onOverlay: () => ({ dismiss() {} }),
  });
  islands.push(mountMarkdown(host, props));
  const { promise, resolve } = Promise.withResolvers<void>();
  const watcher = new MutationObserver(() => {
    if (host.querySelector(selector)) resolve();
  });
  watcher.observe(host, { childList: true, subtree: true });
  flushSync();
  if (!host.querySelector(selector)) await promise;
  watcher.disconnect();
  return { host, props };
}

test("a formula is typeset and named by its TeX; one KaTeX does not know stays as written", async () => {
  const { host } = await drawn(
    "It is $x^2$ but not $\\nonsense{x}$ here.\n\n$$\n\\textcolor{red}{y}\n$$",
    ".katex",
  );
  const inline = host.querySelector(".math-inline");
  expect(inline?.getAttribute("role")).toBe("math");
  expect(inline?.getAttribute("aria-label")).toBe("x^2");
  expect(host.querySelector("p")?.textContent).toContain(
    "but not $\\nonsense{x}$ here.",
  );
  const display = host.querySelector(".math-display");
  expect(display?.getAttribute("tabindex")).toBe("0");
  expect(display?.querySelector<HTMLElement>("[style*=red]") === null).toBe(
    false,
  );
});

test("a mermaid block is drawn once its fence closes, and one of an unknown kind stays code", async () => {
  const flow = "```mermaid\nflowchart LR\n  A[Phone] -->|sealed| B{Relay}";
  const { host, props } = await drawn(
    `${flow}\n\`\`\`\n\n\`\`\`mermaid\ngantt\n  title Plan\n\`\`\``,
    ".figure-image",
  );
  const src = host.querySelector(".figure-image")?.getAttribute("src") ?? "";
  const svg = atob(src.split("base64,")[1] ?? "");
  expect(svg).toContain(">Phone</text>");
  // The renderer's own variables stay for it to resolve; nothing asks for a font.
  expect(svg).toContain("var(--_text)");
  expect(svg).not.toContain("@import");
  expect(host.querySelector("pre")?.textContent).toContain("gantt");

  props.text = flow;
  flushSync();
  expect(host.querySelector(".figure-image") === null).toBe(true);
  expect(host.querySelector("pre")?.textContent).toContain("flowchart LR");
});
