import { expect, test } from "bun:test";
import { embedsFrame, parseLocalEmbed } from "../src/embeds";

test("a local file in an <iframe> says what it is, where it starts and what it is compared with", () => {
  expect(parseLocalEmbed("out/my clip.mp4")).toEqual({
    kind: "video",
    files: ["out/my clip.mp4"],
  });
  expect(parseLocalEmbed("C:\\v\\clip.MP4#t=1:23")).toEqual({
    kind: "video",
    files: ["C:\\v\\clip.MP4"],
    from: 83,
  });
  expect(parseLocalEmbed("voice.mp3#t=83,95.5")).toEqual({
    kind: "audio",
    files: ["voice.mp3"],
    from: 83,
    to: 95.5,
  });
  expect(parseLocalEmbed("a.png?vs=shots/b.jpg")).toEqual({
    kind: "image",
    files: ["a.png", "shots/b.jpg"],
  });
  expect(parseLocalEmbed("file:///C:/r/report.html")?.kind).toBe("page");
  // An end before its start is no end.
  expect(parseLocalEmbed("a.mp4#t=9,3")).toEqual({
    kind: "video",
    files: ["a.mp4"],
    from: 9,
  });
});

test("web addresses, other files and mixed comparisons are no local embed", () => {
  for (const src of [
    "https://example.com/a.mp4",
    "data:text/html,x",
    "notes.txt",
    ".env",
    "a.png?vs=b.mp4",
    "a.mp3?vs=b.mp3",
    "a.html?vs=b.html",
  ])
    expect(parseLocalEmbed(src)).toBeUndefined();
});

test("only an <iframe> outside code counts as showing a file", () => {
  const tag = '<iframe src="a b.mp4#t=3" title="A &amp; B"></iframe>';
  expect(embedsFrame(`Look:\n\n${tag}\n\nDone.`, "a b.mp4#t=3")).toBe(true);
  expect(embedsFrame(tag, "a b.mp4")).toBe(false);
  expect(embedsFrame(`\`${tag}\``, "a b.mp4#t=3")).toBe(false);
  expect(embedsFrame(`\`\`\`html\n${tag}\n\`\`\``, "a b.mp4#t=3")).toBe(false);
  expect(embedsFrame('<img src="a.png">', "a.png")).toBe(false);
});
