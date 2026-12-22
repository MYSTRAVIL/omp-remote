import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick, unmount } from "svelte";
import {
  type FigurePalette,
  closePartialSvg,
  drawSvg,
} from "../src/ui/conversation/figure-svg";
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
  document.documentElement.removeAttribute("style");
  document.documentElement.removeAttribute("data-theme");
  document.body.replaceChildren();
});

const palette: FigurePalette = { fg: "#eee", muted: "#999", c1: "#4ec2c2" };

/** The markup inside a drawing's `data:` URL. */
function markup(src: string | null | undefined): string {
  const body = (src ?? "").split("base64,")[1] ?? "";
  return new TextDecoder().decode(
    Uint8Array.from(atob(body), (char) => char.charCodeAt(0)),
  );
}

test("figure colours are filled in, with a var's own fallback for an unknown one", () => {
  const figure = drawSvg(
    '<svg viewBox="0 0 640 330"><rect fill="var(--c1)" stroke="var( --muted )"/><path fill="var(--brand, rgb(1, 2, 3))"/><text fill="var(--nope)">é ✓</text></svg>',
    palette,
  );
  const svg = markup(figure?.src);
  expect(svg).toContain('<rect fill="#4ec2c2" stroke="#999"/>');
  expect(svg).toContain('<path fill="rgb(1, 2, 3)"/>');
  expect(svg).toContain('<text fill="#eee">é ✓</text>');
  expect(svg).toContain('color="#eee"');
  expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
});

test("the size is the root's px size, else its viewBox; without either it is not drawn", () => {
  const size = (root: string): [number, number] | undefined => {
    const figure = drawSvg(`${root}<g stroke-width="3"/></svg>`, palette);
    return figure && [figure.width, figure.height];
  };
  expect(size('<svg viewBox="0 0 640 330">')).toEqual([640, 330]);
  expect(size('<svg width="100%" viewBox="0 0 640 330">')).toEqual([640, 330]);
  expect(size("<svg width='320px' viewBox='0,0,640,330'>")).toEqual([320, 165]);
  expect(size('<svg width="50" height="20">')).toEqual([50, 20]);
  expect(size("<svg>")).toBeUndefined();

  // A size without a viewBox gets one, so the drawing scales with its box.
  const svg = markup(drawSvg('<svg width="50" height="20"/>', palette)?.src);
  expect(svg).toContain('viewBox="0 0 50 20"');
  expect(svg.match(/\bwidth=/g)).toHaveLength(1);
});

test("a source still streaming is drawn through its last whole tag", () => {
  expect(closePartialSvg('<svg viewBox="0 0')).toBeUndefined();
  expect(closePartialSvg('<svg viewBox="0 0 9 9"><g><rect x="1"/><te')).toBe(
    '<svg viewBox="0 0 9 9"><g><rect x="1"/></g></svg>',
  );
  expect(closePartialSvg('<svg><text a="x>y">half &am')).toBe(
    '<svg><text a="x>y"></text></svg>',
  );
  expect(closePartialSvg("<!-- c --><svg><!-- <g> --></svg> after")).toBe(
    "<svg><!-- <g> --></svg>",
  );
});

test("a drawing is named by its aria-label, else its title", () => {
  const label = (svg: string): string | undefined =>
    drawSvg(svg, palette)?.label;
  expect(label('<svg viewBox="0 0 1 1" aria-label="Flow"/>')).toBe("Flow");
  expect(label('<svg viewBox="0 0 1 1"><title>The\n map</title></svg>')).toBe(
    "The map",
  );
  expect(label('<svg viewBox="0 0 1 1"/>')).toBe("Diagram");
});

/** `md` in the document, with how many viewers hold a history entry. */
function render(md: string): {
  host: HTMLElement;
  props: MarkdownProps;
  opened(): number;
} {
  const host = document.createElement("div");
  host.className = "hp-prose";
  document.body.append(host);
  let open = 0;
  const props = islandProps<MarkdownProps>({
    text: md,
    onOverlay: () => {
      open += 1;
      return {
        dismiss() {
          open -= 1;
        },
      };
    },
  });
  islands.push(mountMarkdown(host, props));
  flushSync();
  return { host, props, opened: () => open };
}

const FENCE =
  '```svg\n<svg viewBox="0 0 640 330" aria-label="Map"><rect fill="var(--fg)"/></svg>\n```';

test("an svg block in a reply is drawn and opens in the viewer with a history entry", async () => {
  const { host, opened } = render(FENCE);
  const open = host.querySelector<HTMLButtonElement>(".figure-open");
  expect(host.querySelector("pre") === null).toBe(true);
  expect(open?.getAttribute("aria-label")).toBe("Open Map");
  expect(open?.querySelector("img")?.getAttribute("width")).toBe("640");
  open?.click();
  flushSync();
  await tick();
  flushSync();
  expect(opened()).toBe(1);
  expect(document.querySelector(".hp-image-viewer") === null).toBe(false);
});

test("an svg the browser cannot draw shows its source until the source changes", () => {
  const { host, props } = render(FENCE);
  host.querySelector("img")?.dispatchEvent(new Event("error"));
  flushSync();
  expect(host.querySelector("pre")?.textContent).toContain("<svg viewBox");
  props.text = FENCE.replace("640", "320");
  flushSync();
  expect(host.querySelector("pre") === null).toBe(true);
  expect(host.querySelector("img")?.getAttribute("width")).toBe("320");
});

test("an svg block with nothing to draw yet, and a block in another language, stay code", () => {
  const { host } = render("```svg\n<svg viewBox=\n```\n\n```xml\n<svg/>\n```");
  expect(host.querySelectorAll("pre")).toHaveLength(2);
  expect(host.querySelector("img") === null).toBe(true);
});

test("a theme change draws the figure again in the new colours", async () => {
  const root = document.documentElement;
  root.style.setProperty("--text", "#e6e3dc");
  const { host } = render(FENCE);
  const drawn = (): string =>
    markup(host.querySelector("img")?.getAttribute("src"));
  expect(drawn()).toContain('fill="#e6e3dc"');
  const seen = Promise.withResolvers<void>();
  const watcher = new MutationObserver(() => seen.resolve());
  watcher.observe(root, { attributeFilter: ["data-theme"] });
  root.style.setProperty("--text", "#1c1a17");
  root.dataset.theme = "light";
  await seen.promise;
  watcher.disconnect();
  flushSync();
  expect(drawn()).toContain('fill="#1c1a17"');
});
