import { expect, onTestFinished, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { imageSources, parseEmbed, sameSource } from "../src/embeds";
import { MAX_RESOURCE_BYTES } from "../src/frames";
import {
  readLocalImage,
  replyImages,
  withLocalImages,
} from "../src/local-image";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);

/** A folder with the image files the tests name. */
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), "omp-local-image-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "shots"));
  writeFileSync(join(dir, "shots", "a.png"), PNG);
  writeFileSync(join(dir, "shots", "with space.png"), PNG);
  writeFileSync(join(dir, "logo.svg"), '<svg viewBox="0 0 1 1"/>');
  writeFileSync(join(dir, "secret.png"), "not an image");
  return dir;
}

test("a lone <img> or <iframe> is an embed, with its attributes unescaped", () => {
  expect(
    parseEmbed(
      ' <img src="https://a.example/?x=1&amp;y=2" alt=\'A "b" > c\'/> ',
    ),
  ).toEqual({
    tag: "img",
    src: "https://a.example/?x=1&y=2",
    label: 'A "b" > c',
  });
  expect(
    parseEmbed('<iframe src="page.html" title="Page"></iframe>'),
  ).toMatchObject({ tag: "iframe", label: "Page" });
  expect(parseEmbed('<img alt="no source">')).toBeUndefined();
  expect(parseEmbed('<img src="a.png"> and text')).toBeUndefined();
  expect(parseEmbed("<image src=a.png>")).toBeUndefined();
});

test("a text's images are found outside code, each once", () => {
  expect(
    imageSources(
      [
        '<img src="a.png">',
        "![x](b.png 'title') and ![y](<c d.png>) and `![z](no.png)`",
        "```html",
        '<img src="no.png">',
        "```",
        '<img src="a.png">',
        '<iframe src="no.html"></iframe>',
      ].join("\n"),
    ),
  ).toEqual(["a.png", "b.png", "c d.png"]);
});

test("an image is found in a list, a quote, a sentence, with parentheses, and after a line of inline code", () => {
  expect(
    imageSources(
      [
        '- <img src="a.png">',
        '> <img src="b.png">',
        'See <img src="c.png"> here',
        "![x](Screenshot(1).png)",
        "```x``` is code",
        "![y](d.png)",
      ].join("\n"),
    ),
  ).toEqual(["a.png", "b.png", "c.png", "Screenshot(1).png", "d.png"]);
});

test("a crafted line is read in time linear to its length", () => {
  const k = 2000;
  const started = performance.now();
  expect(imageSources(`${'![](a "'.repeat(k)}${" ".repeat(4 * k)}x`)).toEqual(
    [],
  );
  withLocalImages(".", "<img ".repeat(20_000));
  // Backtracking took minutes here.
  expect(performance.now() - started).toBeLessThan(2000);
});

test("a source matches the href Markdown makes of it", () => {
  const src = "C:\\Users\\me\\.omp\\a.png";
  expect(sameSource(src, src)).toBe(true);
  expect(sameSource(src, "C:\\Users\\me.omp\\a.png")).toBe(true);
  expect(sameSource("a.png", "b.png")).toBe(false);
});

test("a local image is read by its bytes, from a path or a file: URL", () => {
  const dir = folder();
  const read = { name: "a.png", mimeType: "image/png" };
  expect(readLocalImage(dir, "shots/a.png")).toMatchObject(read);
  expect(readLocalImage("", join(dir, "shots", "a.png"))).toMatchObject(read);
  expect(
    readLocalImage("", pathToFileURL(join(dir, "shots", "a.png")).href),
  ).toMatchObject(read);
  expect(readLocalImage(dir, "logo.svg")?.mimeType).toBe("image/svg+xml");
  // Not an image, a folder, missing, over the budget, a URL.
  expect(readLocalImage(dir, "secret.png")).toBeUndefined();
  expect(readLocalImage(dir, "shots")).toBeUndefined();
  expect(readLocalImage(dir, "shots/none.png")).toBeUndefined();
  expect(readLocalImage(dir, "shots/a.png", 4)).toBeUndefined();
  expect(readLocalImage(dir, "https://a.example/a.png")).toBeUndefined();
});

test("a network path is never opened", () => {
  for (const src of [
    "\\\\server\\share\\a.png",
    "//server/share/a.png",
    "\\\\.\\pipe\\a.png",
    "file://server/share/a.png",
  ])
    expect(readLocalImage(folder(), src)).toBeUndefined();
});

test("a reply's images come with their source as written, a space as %20 too", () => {
  const found = replyImages(
    folder(),
    "![](shots/with%20space.png)\n<img src='shots/a.png'>\n![](gone.png)",
  );
  expect(found.map(({ src, image }) => [src, image.name])).toEqual([
    ["shots/with%20space.png", "with space.png"],
    ["shots/a.png", "a.png"],
  ]);
});

test("a reply's images stay within one image's budget together", () => {
  const dir = folder();
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_RESOURCE_BYTES * 0.6)]);
  writeFileSync(join(dir, "one.png"), big);
  writeFileSync(join(dir, "two.png"), big);
  const found = replyImages(dir, "![](one.png) ![](two.png) ![](shots/a.png)");
  expect(found.map(({ src }) => src)).toEqual(["one.png", "shots/a.png"]);
});

test("a form's path may be escaped as HTML and URLs are", () => {
  const dir = folder();
  writeFileSync(join(dir, "a&b.png"), PNG);
  const html = withLocalImages(
    dir,
    '<img src="shots/with%20space.png"><img src="a&amp;b.png">',
  );
  expect(html.match(/data:image\/png/g)).toHaveLength(2);
});

test("a form's image files go into its HTML; a remote or missing one keeps its source", () => {
  const html = withLocalImages(
    folder(),
    `<form><img alt="A" src="shots/a.png"><img src='gone.png'><img src="https://a.example/b.png"><p>src="shots/a.png"</p></form>`,
  );
  expect(html).toBe(
    `<form><img alt="A" src="data:image/png;base64,${PNG.toString("base64")}"><img src='gone.png'><img src="https://a.example/b.png"><p>src="shots/a.png"</p></form>`,
  );
});
