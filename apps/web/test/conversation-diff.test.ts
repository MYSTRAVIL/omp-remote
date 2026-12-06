import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ToolDiffFile, UplinkFrame } from "@omp-remote/protocol";
import { flushSync } from "svelte";
import { type ToolEntry, buildTranscript } from "../src/core/transcript";
import type { ToolCardProps } from "../src/ui/conversation/tool-card";
import { type CardIsland, mountToolCard } from "./fixtures/islands.svelte";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
/** The cards a test mounted, unmounted after it. */
const mounted: CardIsland<ToolCardProps>[] = [];
afterEach(() => {
  for (const card of mounted.splice(0)) card.destroy();
  document.body.replaceChildren();
});

/** An ended edit call "c1" with `diff`, its result text in `preview`. */
function editEnd(diff?: ToolDiffFile[]): UplinkFrame {
  return {
    t: "tool",
    sessionId: "s1",
    phase: "end",
    callId: "c1",
    name: "edit",
    status: "done",
    preview: "Updated src/app.ts",
    title: "src/app.ts",
    diff,
  };
}

/** The call `frames` build, as the transcript holds it. */
function call(frames: UplinkFrame[]): ToolEntry {
  const entry = buildTranscript(frames).entries[0];
  if (entry?.kind !== "tool") throw new Error("no tool entry");
  return entry;
}

/** A tool card on screen for the call `frames` build. */
function drawCard(frames: UplinkFrame[]): CardIsland<ToolCardProps> {
  const card = mountToolCard({
    entry: call(frames),
    open: true,
    onToggle: () => {},
    onFetchOutput: () => {},
  });
  mounted.push(card);
  document.body.append(card.node);
  return card;
}

/** A row's classes, without the one Svelte scopes its styles by. */
function classes(node: Element | null | undefined): string {
  return [...(node?.classList ?? [])]
    .filter((name) => !name.startsWith("svelte-"))
    .join(" ");
}

function rows(card: HTMLElement): string[][] {
  return [...card.querySelectorAll(".tool-diff-line")].map((row) => [
    classes(row),
    row.querySelector(".tool-diff-num")?.textContent ?? "",
    row.querySelector(".tool-diff-sign")?.textContent ?? "",
    row.querySelector(".tool-diff-text")?.textContent ?? "",
  ]);
}

const ONE_FILE: ToolDiffFile[] = [
  {
    path: "C:\\work\\src\\app.ts",
    lines: [
      { kind: "ctx", line: 3, text: "  keep();" },
      { kind: "del", line: 4, text: "  old(<b>x</b>);" },
      { kind: "add", line: 4, text: "  next(<b>x</b>);" },
      { kind: "gap", text: "" },
      { kind: "add", line: 20, text: "\tend();" },
    ],
  },
];

test("a diff replaces the preview with one row per line, signed and numbered, text verbatim", () => {
  const card = drawCard([editEnd(ONE_FILE)]).node;
  expect(card.querySelector<HTMLElement>(".tool-preview")?.hidden).toBe(true);
  expect(rows(card)).toEqual([
    ["tool-diff-line ctx", "3", "", "  keep();"],
    ["tool-diff-line del", "4", "-", "  old(<b>x</b>);"],
    ["tool-diff-line add", "4", "+", "  next(<b>x</b>);"],
    ["tool-diff-line gap", "", "", "⋯"],
    ["tool-diff-line add", "20", "+", "\tend();"],
  ]);
  // The markup in the file's text stays text: no element was made of it.
  expect(card.querySelector(".tool-diff b") === null).toBe(true);
  expect(card.querySelector(".tool-diff-path")?.textContent).toBe(
    "C:\\work\\src\\app.ts",
  );
});

test("the subtitle names the one file, or counts several, with the full paths as its title", () => {
  const one = drawCard([editEnd(ONE_FILE)]).node;
  const detail = one.querySelector<HTMLElement>(".tool-detail");
  expect(detail?.textContent).toBe("app.ts");
  expect(detail?.title).toBe("C:\\work\\src\\app.ts");

  const several = drawCard([
    editEnd([
      { path: "/repo/a.ts", lines: [{ kind: "add", line: 1, text: "a" }] },
      { path: "/repo/lib/b.ts", lines: [{ kind: "del", line: 2, text: "b" }] },
    ]),
  ]).node;
  expect(several.querySelector(".tool-detail")?.textContent).toBe("2 files");
  expect(
    [...several.querySelectorAll(".tool-diff-path")].map((p) => p.textContent),
  ).toEqual(["/repo/a.ts", "/repo/lib/b.ts"]);
});

test("an unknown path keeps the call's own title as the subtitle", () => {
  const card = drawCard([
    editEnd([{ path: "", lines: [{ kind: "add", line: 1, text: "a" }] }]),
  ]).node;
  expect(card.querySelector(".tool-detail")?.textContent).toBe("src/app.ts");
  expect(card.querySelector(".tool-diff-path") === null).toBe(true);
});

test("a clipped file ends with a quiet … row, even with no lines", () => {
  const card = drawCard([
    editEnd([
      {
        path: "/repo/a.ts",
        lines: [{ kind: "add", line: 1, text: "a" }],
        clipped: true,
      },
      { path: "/repo/b.ts", lines: [], clipped: true },
    ]),
  ]).node;
  const files = [...card.querySelectorAll(".tool-diff-file")];
  expect(files.map((f) => classes(f.lastElementChild))).toEqual([
    "tool-diff-line more",
    "tool-diff-line more",
  ]);
  expect(files[1]?.textContent).toBe("/repo/b.ts…");
});

test("redrawing the same entry keeps one set of rows", () => {
  const frames = [editEnd(ONE_FILE)];
  const card = drawCard(frames);
  card.props.entry = call(frames);
  flushSync();
  card.props.entry = call([editEnd(structuredClone(ONE_FILE))]);
  flushSync();
  expect(card.node.querySelectorAll(".tool-diff").length).toBe(1);
  expect(card.node.querySelectorAll(".tool-diff-line").length).toBe(5);
});

test("a tool without a diff keeps its preview and draws no diff", () => {
  const card = drawCard([editEnd()]).node;
  const preview = card.querySelector<HTMLElement>(".tool-preview");
  expect(preview?.hidden).toBe(false);
  expect(preview?.textContent).toBe("Updated src/app.ts");
  expect(card.querySelector(".tool-diff") === null).toBe(true);
  expect(card.querySelector(".tool-detail")?.textContent).toBe("src/app.ts");
  expect(card.querySelector(".tool-detail")?.hasAttribute("title")).toBe(false);
});
