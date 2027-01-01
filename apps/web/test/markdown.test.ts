import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { EmbedFetchFrame, EmbedSetFetchFrame } from "@omp-remote/protocol";
import { flushSync, unmount } from "svelte";
import { EmbedLoads } from "../src/core/embed-loads";
import { EmbedNotes } from "../src/core/embed-notes";
import { islandProps } from "../src/ui/island-props.svelte";
import {
  type MarkdownIsland,
  type MarkdownProps,
  mountMarkdown,
} from "./fixtures/islands.svelte";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const islands: MarkdownIsland[] = [];
afterEach(() => {
  for (const island of islands.splice(0)) void unmount(island);
  flushSync();
});

/** `md` rendered by the Markdown island into a detached `.hp-prose` box. */
function render(md: string): HTMLElement {
  return renderLive(md).host;
}

/** As `render`, keeping the island's props to stream a new text into it. */
function renderLive(md: string): { host: HTMLElement; props: MarkdownProps } {
  const host = document.createElement("div");
  host.className = "hp-prose";
  const props = islandProps<MarkdownProps>({
    text: md,
    media: [],
    onOverlay: () => ({ dismiss() {} }),
  });
  islands.push(mountMarkdown(host, props));
  return { host, props };
}

test("a GFM table renders as a table with header and body cells", () => {
  const host = render("| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |");
  expect(host.querySelector("table") === null).toBe(false);
  expect(
    [...host.querySelectorAll("thead th")].map((c) => c.textContent),
  ).toEqual(["A", "B"]);
  const rows = [...host.querySelectorAll("tbody tr")].map((tr) =>
    [...tr.querySelectorAll("td")].map((td) => td.textContent),
  );
  expect(rows).toEqual([
    ["1", "2"],
    ["3", "4"],
  ]);
});

test("a table scrolls sideways in Hardpoint's prose box, which takes focus", () => {
  const host = render("| A | B |\n| --- | --- |\n| 1 | 2 |");
  const box = host.querySelector(".hp-prose-scroll");
  expect(box?.getAttribute("tabindex")).toBe("0");
  expect(box?.firstElementChild?.tagName).toBe("TABLE");
  expect(host.querySelector(".table-wrap") === null).toBe(true);
});

test("table column alignment is carried to the cells", () => {
  const host = render("| L | R |\n| :--- | ---: |\n| a | b |");
  const th = host.querySelectorAll<HTMLElement>("thead th");
  expect(th[0]?.style.textAlign).toBe("left");
  expect(th[1]?.style.textAlign).toBe("right");
});

test("raw HTML is rendered as text, never as elements", () => {
  const host = render("<script>alert(1)</script> and <b>hi</b>");
  expect(host.querySelector("script") === null).toBe(true);
  expect(host.querySelector("b") === null).toBe(true);
  expect(host.textContent).toContain("alert(1)");
});

test("a raw HTML block renders as its source text", () => {
  const host = render(
    '<div onclick="x()">\n<img src=x onerror=alert(1)>\n</div>',
  );
  expect(host.querySelector("div:not(.embed)") === null).toBe(true);
  expect(host.querySelector("img") === null).toBe(true);
  // A picture in it is named, as one on its own is; nothing loads.
  expect(host.textContent).toContain('<div onclick="x()">');
  expect(host.querySelector("code")?.textContent).toBe("x");
  expect(host.querySelector("[onerror], [src]") === null).toBe(true);
});

test("a javascript: link never becomes an anchor", () => {
  const host = render("[x](javascript:alert(1))");
  expect(host.querySelector("a") === null).toBe(true);
  expect(host.querySelector("[href]") === null).toBe(true);
  expect(host.textContent).toContain("x");
});

test("a link that would open a pairing prompt never becomes an anchor: relative, absolute, or autolinked", () => {
  const host = render(
    "[a](#pair=abc) [b](/#pair=abc) [c](https://relay.example/#pair=abc) https://relay.example/#PAIR=abc",
  );
  expect(host.querySelector("a") === null).toBe(true);
  expect(host.querySelector("[href]") === null).toBe(true);
  expect(host.textContent).toContain("https://relay.example/#PAIR=abc");
  // Other fragments still link.
  expect(render("[d](#section)").querySelector("a")?.getAttribute("href")).toBe(
    "#section",
  );
});

test("a safe link becomes an anchor with a hardened rel/target", () => {
  const host = render("[docs](https://example.com)");
  const a = host.querySelector("a");
  expect(a?.getAttribute("href")).toBe("https://example.com");
  expect(a?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(a?.getAttribute("target")).toBe("_blank");
  expect(a?.textContent).toBe("docs");
});

test("a remote image or page is a link that loads nothing until it is tapped", () => {
  const host = render(
    'See ![alt text](https://evil.example/beacon.png)\n\n<img src="https://evil.example/b.png?a=1&amp;b=2" alt="Chart">\n\n<iframe src="https://example.com/live" title="Live"></iframe>',
  );
  expect(host.querySelector("img, iframe, [src]") === null).toBe(true);
  expect(
    [...host.querySelectorAll("a")].map((a) => [
      a.textContent,
      a.getAttribute("href"),
    ]),
  ).toEqual([
    ["alt text", "https://evil.example/beacon.png"],
    ["Chart", "https://evil.example/b.png?a=1&b=2"],
    ["Live", "https://example.com/live"],
  ]);
  expect(host.textContent).not.toContain("<img");
  // Each on a line of its own, as written.
  expect(host.querySelectorAll(".embed > a")).toHaveLength(2);
});

test("an image file the host sent is drawn where the text names it; one it did not send is named", () => {
  const { host, props } = renderLive(
    'Before\n\n<img src="shots/a.png" alt="Layout">\nafter it\n\n![](shots/b.png)',
  );
  expect(host.querySelector("img") === null).toBe(true);
  expect(host.textContent).toContain("Layout (shots/a.png)");
  props.media = [
    {
      mediaId: "r:src0",
      src: "shots/a.png",
      name: "a.png",
      mimeType: "image/png",
      size: 1,
      totalChunks: 1,
      chunks: [],
      received: 1,
      status: "ready",
      dataUrl: "data:image/png;base64,AAAA",
    },
  ];
  flushSync();
  expect(host.querySelector("img")?.getAttribute("src")).toBe(
    "data:image/png;base64,AAAA",
  );
  expect(host.textContent).not.toContain("Layout");
  expect(host.textContent).toContain("after it");
  expect(host.querySelector("code")?.textContent).toBe("shots/b.png");
});

test("a picture in a link is its name, so a tap follows the link", () => {
  const host = render("[![CI](https://x.example/b.svg)](https://x.example/ci)");
  const links = [...host.querySelectorAll("a")];
  expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["CI", "https://x.example/ci"],
  ]);
});

test("inline emphasis, strong, strikethrough, and code map to their tags", () => {
  const host = render("**b** _i_ ~~s~~ `c`");
  expect(host.querySelector("strong")?.textContent).toBe("b");
  expect(host.querySelector("em")?.textContent).toBe("i");
  expect(host.querySelector("del")?.textContent).toBe("s");
  expect(host.querySelector("code")?.textContent).toBe("c");
  // Inline elements sit in the text as written, with no added spaces.
  expect(render("a**b**c").textContent).toBe("abc");
});

test("a diff block tints its lines and shows the file its fence names; code in another language is highlighted", () => {
  const host = render(
    "```diff src/foo.ts\n-old\n+new\n```\n\n```ts\nconst a = 1; // one\n```",
  );
  const text = (selector: string): (string | null)[] =>
    [...host.querySelectorAll(selector)].map((node) => node.textContent);
  expect(text(".hp-prose-code-title")).toEqual(["src/foo.ts"]);
  expect(text(".hp-code-del, .hp-code-add")).toEqual(["-old\n", "+new"]);
  expect(text(".hp-code-keyword, .hp-code-number, .hp-code-comment")).toEqual([
    "const",
    "1",
    "// one",
  ]);
});

test("a fenced code block keeps its literal content unparsed", () => {
  const host = render("```\n**not bold**\n<b>x</b>\n```");
  expect(host.querySelector("pre code")?.textContent).toBe(
    "**not bold**\n<b>x</b>",
  );
  expect(host.querySelector("strong") === null).toBe(true);
  expect(host.querySelector("b") === null).toBe(true);
});

test("headings and lists render to their tags", () => {
  const host = render("## Title\n\n- one\n- two\n\n3. three\n4. four");
  expect(host.querySelector("h2")?.textContent).toBe("Title");
  expect(
    [...host.querySelectorAll("ul li")].map((li) => li.textContent),
  ).toEqual(["one", "two"]);
  expect(host.querySelector("ol")?.getAttribute("start")).toBe("3");
});

test("a task list renders disabled checkboxes reflecting state", () => {
  const host = render("- [x] done\n- [ ] todo");
  const boxes = [
    ...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ];
  expect(boxes.length).toBe(2);
  expect(boxes[0]?.checked).toBe(true);
  expect(boxes[1]?.checked).toBe(false);
  expect(boxes.every((b) => b.disabled)).toBe(true);
  // The box stands for the `[x]`: its source is not shown as well.
  expect(host.textContent).not.toContain("[x]");
  expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "done",
    "todo",
  ]);
});

test("a streamed text updates the blocks in place: an unchanged block keeps its node", () => {
  const { host, props } = renderLive("First paragraph.\n\nSecond");
  const first = host.querySelector("p");
  props.text = "First paragraph.\n\nSecond, growing\n\n- a list";
  flushSync();
  const paragraphs = [...host.querySelectorAll("p")];
  expect(paragraphs.length).toBe(2);
  expect(paragraphs[0] === first).toBe(true);
  expect(paragraphs[1]?.textContent).toBe("Second, growing");
  expect(host.querySelector("ul li")?.textContent).toBe("a list");
});

test("omp's callouts render as Hardpoint notices in their tone, with no fence lines left", () => {
  const host = render(
    "Before.\n\n:::note Heads up\nThe **cache** is cold.\n:::\n\n:::warning\nCareful.\n:::\n\nAfter.",
  );
  const notices = [...host.querySelectorAll<HTMLElement>(".hp-notice")];
  expect(
    notices.map((n) => n.querySelector(".hp-notice-title")?.textContent),
  ).toEqual(["Heads up", "Warning"]);
  expect(notices.map((n) => n.dataset.tone ?? null)).toEqual([null, "warn"]);
  expect(notices[0]?.querySelector("strong")?.textContent).toBe("cache");
  expect(host.textContent).not.toContain(":::");
  expect([...host.querySelectorAll("p")].at(-1)?.textContent).toBe("After.");
});

test("a GitHub alert is a callout too; an unknown kind stays a quote", () => {
  const host = render(
    "> [!CAUTION] Data loss\n> This drops the table.\n\n> [!FOO]\n> plain",
  );
  const notice = host.querySelector<HTMLElement>(".hp-notice");
  expect(notice?.dataset.tone).toBe("danger");
  expect(notice?.querySelector(".hp-notice-title")?.textContent).toBe(
    "Data loss",
  );
  expect(notice?.textContent).toContain("This drops the table.");
  expect(host.querySelector("blockquote")?.textContent).toContain("[!FOO]");
});

test("a details fold is a closed disclosure titled by its summary", () => {
  const host = render(":::details Full log\nline one\n:::");
  const trigger = host.querySelector("button");
  expect(trigger?.textContent).toContain("Full log");
  expect(trigger?.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain(":::");
});

test("tabs nest by fence length and stack as titled sections; a colon line in code stays code", () => {
  const host = render(
    "::::tabs\n:::tab Bun\n```sh\nbun i\n:::\n```\n:::\n:::tab npm\nnpm i\n:::\n::::\n\n:::column Before\nold\n:::\n\n:::column After\nnew\n:::",
  );
  expect([...host.querySelectorAll("h4")].map((h) => h.textContent)).toEqual([
    "Bun",
    "npm",
    "Before",
    "After",
  ]);
  expect(host.querySelector("pre code")?.textContent).toBe("bun i\n:::");
  expect(host.textContent).not.toContain("::::");
  expect(host.textContent).not.toContain(":::tab");
});

test("a block still streaming without its closer renders its body; an unknown name stays text", () => {
  const host = render(":::steps\n- ✓ built\n- ○ deploy");
  expect([...host.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "✓ built",
    "○ deploy",
  ]);
  expect(host.textContent).not.toContain(":::steps");
  expect(render(":::foo Bar\nx\n:::").textContent).toContain(":::foo Bar");
});

/** `md` as a finished reply whose host sends local files; what was asked of it. */
function renderFiles(md: string) {
  const { host, props } = renderLive(md);
  const loads = new EmbedLoads();
  const asked: (EmbedFetchFrame | EmbedSetFetchFrame)[] = [];
  loads.connect((frame) => asked.push(frame) > 0);
  props.files = { loads, sessionId: "s1", msgId: "m1" };
  flushSync();
  const send = (part: 0 | 1, src: string, mimeType: string): void => {
    loads.take({
      t: "embedData",
      sessionId: "s1",
      msgId: "m1",
      src,
      part,
      mimeType,
      size: 1,
      offset: 0,
      data: "AA==",
      ...(part === 0 ? { note: "1:23 to 2:53" } : {}),
    });
    flushSync();
  };
  return { host, asked, send, loads, props };
}

test("an <iframe> with a local file is a card that fetches it only when tapped", () => {
  const { host, asked, send } = renderFiles(
    '<iframe src="out/clip.mp4#t=1:23" title="The jump"></iframe>',
  );
  const card = host.querySelector<HTMLButtonElement>(".embed-card button");
  expect(card?.textContent?.replace(/\s+/g, " ").trim()).toBe(
    "The jump Video · 1:23 · clip.mp4#t=1:23".replace("#t=1:23", ""),
  );
  expect(asked).toEqual([]);
  expect(host.querySelector("video, iframe") === null).toBe(true);
  card?.click();
  flushSync();
  expect(asked).toEqual([
    {
      t: "embedFetch",
      sessionId: "s1",
      msgId: "m1",
      src: "out/clip.mp4#t=1:23",
      part: 0,
      offset: 0,
    },
  ]);
  send(0, "out/clip.mp4#t=1:23", "video/mp4");
  expect(host.querySelector("video")?.getAttribute("src")).toMatch(/^blob:/);
  expect(host.querySelector(".embed-caption")?.textContent).toBe(
    "The jump · 1:23 to 2:53",
  );
});

test("a comparison asks for both files and shows them once both are here", () => {
  const src = "shots/a.png?vs=b.png";
  const { host, asked, send } = renderFiles(`<iframe src="${src}"></iframe>`);
  host.querySelector<HTMLButtonElement>(".embed-card button")?.click();
  flushSync();
  expect(asked.map((frame) => frame.t === "embedFetch" && frame.part)).toEqual([
    0, 1,
  ]);
  send(0, src, "image/png");
  expect(host.querySelector("img") === null).toBe(true);
  send(1, src, "image/png");
  expect([...host.querySelectorAll("img")].map((img) => img.alt)).toEqual([
    "a.png",
    "b.png",
  ]);
  expect(host.querySelector('input[type="range"]') === null).toBe(false);
});

test("a local HTML file runs in a frame without an origin", () => {
  const { host, send } = renderFiles('<iframe src="report.html"></iframe>');
  host.querySelector<HTMLButtonElement>(".embed-card button")?.click();
  send(0, "report.html", "text/html");
  const frame = host.querySelector("iframe");
  expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(frame?.getAttribute("src")).toMatch(/embed-page\.html$/);
});

test("without a host that sends files, a local <iframe> stays its name", () => {
  const host = render('<iframe src="clip.mp4" title="Clip"></iframe>');
  expect(host.textContent).toContain("Clip (clip.mp4)");
  expect(host.querySelector("button") === null).toBe(true);
});

test("a set lists its pictures on a tap, fetches the large one shown, and Pick keeps its name", () => {
  const src = "looks/*.webp";
  const { host, asked, loads, props } = renderFiles(
    `<iframe src="${src}" title="Looks"></iframe>`,
  );
  // A host without `embedNotes` knows no sets.
  expect(host.querySelector("button") === null).toBe(true);
  expect(host.textContent).toContain("Looks (looks/*.webp)");
  const notes = new EmbedNotes(localStorage);
  const of = { sessionId: "s1", msgId: "m1", src };
  props.files = { loads, notes, sessionId: "s1", msgId: "m1" };
  flushSync();
  const press = (label: string): void => {
    [...host.querySelectorAll("button")]
      .find(
        (b) =>
          (b.getAttribute("aria-label") ?? b.textContent)?.trim() === label,
      )
      ?.click();
    flushSync();
  };
  host.querySelector<HTMLButtonElement>(".embed-card button")?.click();
  flushSync();
  expect(asked).toEqual([{ t: "embedSetFetch", ...of }]);
  loads.take({ t: "embedSet", ...of, files: ["looks/a.webp", "looks/b.webp"] });
  flushSync();
  const fetched = () =>
    asked.flatMap((f) => (f.t === "embedFetch" && !f.small ? [f.file] : []));
  expect(fetched()).toEqual(["looks/a.webp"]);
  press("Next picture");
  expect(fetched()).toEqual(["looks/a.webp", "looks/b.webp"]);
  press("Pick");
  expect(notes.picked("s1", "looks/b.webp")).toBe(true);
  expect(host.querySelector(".is-picked")?.getAttribute("aria-label")).toBe(
    "looks/b.webp, picked",
  );
  press("Unpick");
  expect(notes.list("s1")).toEqual([]);
});
