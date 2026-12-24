import { expect, test } from "bun:test";
import { ToolFrame } from "../src/frames";
import {
  TOOL_DIFF_MAX_LINES,
  TOOL_PREVIEW_MAX,
  TOOL_TITLE_MAX,
  askResultCard,
  chunkToolOutput,
  clippedToolOutput,
  describeToolCall,
  replyRowId,
  replyWriteText,
  toolDiff,
  toolPreview,
  toolReplies,
} from "../src/tool-card";

const output = (text: string) => ({ content: [{ type: "text", text }] });

test("a card is titled by the call's intent, else its key argument on one line", () => {
  expect(
    describeToolCall("bash", { command: "git status" }, "Check the tree").title,
  ).toBe("Check the tree");
  const heredoc = describeToolCall("bash", {
    command: "cat <<'EOF'\nhello\nEOF",
  });
  expect(heredoc.title).toBe("cat <<'EOF' hello EOF");
  // The body keeps the argument's lines.
  expect(heredoc.argument).toBe("cat <<'EOF'\nhello\nEOF");
  // What the call acts on outranks where: a search names its pattern.
  expect(describeToolCall("grep", { path: "src", pattern: "TODO" }).title).toBe(
    "TODO",
  );
  const long = describeToolCall("bash", { command: "x".repeat(500) }).title;
  expect(long.length).toBe(TOOL_TITLE_MAX);
  expect(long.endsWith("\u2026")).toBe(true);
});

test("a call with no key argument is summarized by its arguments; one with none has no title", () => {
  expect(describeToolCall("ast_edit", { paths: ["src/main.ts"] }).title).toBe(
    '{"paths":["src/main.ts"]}',
  );
  expect(describeToolCall("todo", {})).toEqual({
    name: "todo",
    title: "",
    argument: "",
    file: "",
  });
});

test("an xd:// write is named and summarized by the device it runs, never as a file write", () => {
  expect(
    describeToolCall("write", {
      path: "xd://lsp",
      content: JSON.stringify({ query: "findRefs" }),
    }),
  ).toEqual({ name: "lsp", title: "findRefs", argument: "findRefs", file: "" });
  expect(describeToolCall("read", { path: "shots/a.png:img" }).file).toBe(
    "shots/a.png:img",
  );
});

test("a write to out:// is a reply whose text is the content; any other call is none", () => {
  expect(
    replyWriteText("write", { path: "out://", content: "**Done** with A." }),
  ).toBe("**Done** with A.");
  expect(
    replyWriteText("write", { path: "OUT://progress", content: "Halfway." }),
  ).toBe("Halfway.");
  // omp reads `file_path` when `path` is absent.
  expect(replyWriteText("write", { file_path: "out://", content: "Hi." })).toBe(
    "Hi.",
  );
  expect(replyWriteText("write", { path: "out://" })).toBe("");
  expect(
    replyWriteText("write", { path: "notes/out.md", content: "x" }),
  ).toBeUndefined();
  expect(
    replyWriteText("write", { path: "xd://lsp", content: "{}" }),
  ).toBeUndefined();
  expect(replyWriteText("read", { path: "out://" })).toBeUndefined();
  expect(replyWriteText("write", "out://")).toBeUndefined();
});

test("a result's replies are its details' reply strings, oldest first", () => {
  expect(
    toolReplies({
      content: [{ type: "text", text: "ok" }],
      details: { replies: ["first", 7, "second"] },
    }),
  ).toEqual(["first", "second"]);
  expect(toolReplies({ content: [], details: {} })).toEqual([]);
  expect(toolReplies({ details: { replies: "one" } })).toEqual([]);
  expect(toolReplies(undefined)).toEqual([]);
  expect(toolReplies("text")).toEqual([]);
});

test("a reply's row is keyed by its call and position", () => {
  expect(replyRowId("call-1")).toBe("call-1:reply:0");
  expect(replyRowId("call-1", 2)).toBe("call-1:reply:2");
});

test("the body shows the argument, then the head of the output once there is any", () => {
  const card = describeToolCall("bash", { command: "git status --short" });
  expect(toolPreview(card, undefined)).toBe("git status --short");
  expect(
    toolPreview(card, {
      content: [
        { type: "text", text: " M a.ts\r\n M b.ts\n" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    }),
  ).toBe("git status --short\n\n M a.ts\n M b.ts");
  // A stored result message's content array reads the same.
  expect(toolPreview(card, [{ type: "text", text: "clean" }])).toBe(
    "git status --short\n\nclean",
  );
  // A call whose start this emitter never saw shows its output alone.
  expect(toolPreview(undefined, output("done"))).toBe("done");
});

test("a huge argument and output are cut to the body's bound, the cut marked", () => {
  const card = describeToolCall("write", {
    path: "notes.md",
    content: "ignored",
  });
  const lines = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\n");
  const preview = toolPreview(card, output(lines));
  expect(preview.length).toBeLessThanOrEqual(TOOL_PREVIEW_MAX);
  expect(preview.startsWith("notes.md\n\nline 0\nline 1\n")).toBe(true);
  expect(preview.endsWith("\n\u2026")).toBe(true);
  expect(preview).not.toContain("line 4999");

  const wide = describeToolCall("bash", { command: "y".repeat(100_000) });
  const body = toolPreview(wide, output("z".repeat(100_000)));
  expect(body.length).toBeLessThanOrEqual(TOOL_PREVIEW_MAX);
  expect(body).toContain("y\u2026\n\nz");
});

test("terminal escape sequences are stripped from a card, the text kept", () => {
  const colored =
    "\u001b[1;31merror\u001b[0m: \u001b[38;5;208mfile.ts\u001b[39m\r\n" +
    "\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007 and " +
    "\u001b]0;title\u001b\\done\u001b(B\u001b[?25h\u009b2Kok";
  expect(toolPreview(undefined, output(colored))).toBe(
    "error: file.ts\nlink and doneok",
  );
  const call = describeToolCall("bash", {
    command: "printf '\u001b[32mgreen\u001b[0m'",
  });
  expect(call.title).toBe("printf 'green'");
  expect(call.argument).toBe("printf 'green'");
  // Escapes count for nothing toward the bound: the text left is not cut.
  const lines = Array.from({ length: 30 }, (_, i) => `\u001b[2m${i}\u001b[0m`);
  expect(toolPreview(undefined, output(lines.join("\n")))).toBe(
    Array.from({ length: 30 }, (_, i) => `${i}`).join("\n"),
  );
});

test("the whole output is offered only when the preview cuts it, cleaned as the card shows it", () => {
  // Exactly what the preview holds: thirty lines, or 1498 characters.
  const fits = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  expect(clippedToolOutput(output(fits))).toBeUndefined();
  expect(clippedToolOutput(output("x".repeat(1498)))).toBeUndefined();
  // Trailing blank space and escape codes never make a cut.
  expect(clippedToolOutput(output(`\u001b[32m${fits}\u001b[0m\n\n`))).toBe(
    undefined,
  );
  expect(clippedToolOutput({ content: [] })).toBeUndefined();

  // One line more, or one character more, is a cut: the rest is offered whole.
  const colored = `${fits}\r\n\u001b[31mline 30\u001b[0m\n`;
  expect(clippedToolOutput(output(colored))).toBe(`${fits}\nline 30`);
  expect(clippedToolOutput(output("x".repeat(1499)))).toBe("x".repeat(1499));
  // Text blocks join as the preview joins them; images add nothing.
  const blocks = {
    content: [
      { type: "text", text: "a".repeat(1000) },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "text", text: "b".repeat(1000) },
    ],
  };
  expect(clippedToolOutput(blocks)).toBe(
    `${"a".repeat(1000)}\n${"b".repeat(1000)}`,
  );
});

test("output chunks join back to the text and never split a surrogate pair", () => {
  expect(chunkToolOutput("")).toEqual([""]);
  expect(chunkToolOutput("abcdef", 3)).toEqual(["abc", "def"]);
  expect(chunkToolOutput("abcdefg", 3)).toEqual(["abc", "def", "g"]);
  // A pair across the boundary moves whole into the next chunk.
  const emoji = "ab\u{1F600}cd";
  const chunks = chunkToolOutput(emoji, 3);
  expect(chunks).toEqual(["ab", "\u{1F600}c", "d"]);
  expect(chunks.join("")).toBe(emoji);
  const big = "0123456789".repeat(20_000);
  const parts = chunkToolOutput(big);
  expect(parts.length).toBe(4);
  expect(parts.join("")).toBe(big);
});

const edited = (details: object) => ({ content: [], details });

test("an edit's diff keeps each line's kind and number, gaps only between lines", () => {
  const diff = toolDiff(
    edited({
      path: "a.ts",
      diff: "\n 1|keep\r\n-2|\u001b[31mold\u001b[0m\n+2|new  \n\n\n 9|tail\n\n",
    }),
  );
  expect(diff).toEqual([
    {
      path: "a.ts",
      lines: [
        { kind: "ctx", line: 1, text: "keep" },
        { kind: "del", line: 2, text: "old" },
        { kind: "add", line: 2, text: "new" },
        { kind: "gap", text: "" },
        { kind: "ctx", line: 9, text: "tail" },
      ],
    },
  ]);
  // The call's own path names a file the result does not.
  expect(toolDiff(edited({ diff: "+1|x" }), "b.ts")?.[0]?.path).toBe("b.ts");
  // No diff: no field at all.
  expect(toolDiff(edited({}))).toBeUndefined();
  expect(toolDiff({ content: [] })).toBeUndefined();
  expect(toolDiff(edited({ diff: "not a diff line" }))).toBeUndefined();
  // A line may hold a JavaScript line separator; it is still a line.
  expect(toolDiff(edited({ diff: "+1|a\u2028b" }))?.[0]?.lines).toEqual([
    { kind: "add", line: 1, text: "a\u2028b" },
  ]);
});

test("a long diff is cut to its budget, and later files keep only their names", () => {
  const many = Array.from(
    { length: TOOL_DIFF_MAX_LINES + 10 },
    (_, i) => `+${i + 1}|line ${i}`,
  ).join("\n");
  const diff = toolDiff(
    edited({
      perFileResults: [
        { path: "big.ts", diff: many },
        { path: "next.ts", diff: "+1|x" },
      ],
    }),
  );
  expect(diff?.[0]?.lines).toHaveLength(TOOL_DIFF_MAX_LINES);
  expect(diff?.[0]?.clipped).toBe(true);
  expect(diff?.[1]).toEqual({ path: "next.ts", lines: [], clipped: true });

  // One very long line ends in "…" within its bound.
  const wide = toolDiff(edited({ diff: `+1|${"x".repeat(5000)}` }));
  const text = wide?.[0]?.lines[0]?.text ?? "";
  expect(text.length).toBeLessThan(5000);
  expect(text.endsWith("\u2026")).toBe(true);
});

test("an edit that left some of its files as they were names them and why; one that changed none has no diff", () => {
  const failed = {
    path: "b.ts",
    diff: "",
    isError: true,
    errorText: "No match for the old text\n",
  };
  const applied = { path: "a.ts", diff: "+1|x" };
  expect(
    toolDiff(
      edited({ perFileResults: [applied, failed, { ...applied, path: "c" }] }),
    ),
  ).toEqual([
    { path: "a.ts", lines: [{ kind: "add", line: 1, text: "x" }] },
    { path: "b.ts", lines: [], failed: "No match for the old text" },
    { path: "c", lines: [{ kind: "add", line: 1, text: "x" }] },
  ]);
  // The reason is bounded, and there even when omp gives none.
  const why = (errorText?: string) =>
    toolDiff(
      edited({ perFileResults: [applied, { ...failed, errorText }] }),
    )?.[1]?.failed ?? "";
  expect(why("x".repeat(5000)).length).toBeLessThanOrEqual(300);
  expect(why()).toBe("The edit was not applied.");
  // Every file failed: the card is an error and shows omp's own text.
  expect(toolDiff(edited({ perFileResults: [failed] }))).toBeUndefined();
});

test("a tool frame's diff is optional, and an unknown line kind reads as context", () => {
  const frame = {
    t: "tool",
    sessionId: "s",
    phase: "end",
    callId: "c",
    name: "edit",
    status: "done",
    preview: "p",
  };
  // An older host's frame, without the field, still parses.
  const old: unknown = ToolFrame.parse(frame);
  expect(old).toEqual(frame);
  const parsed = ToolFrame.parse({
    ...frame,
    diff: [{ path: "a", lines: [{ kind: "moved", line: 3, text: "x" }] }],
  });
  expect(parsed.diff?.[0]?.lines[0]?.kind).toBe("ctx");
});

test("an answered ask shows each question with the options chosen and the text typed", () => {
  const card = askResultCard(undefined, {
    content: [{ type: "text", text: "User answers: ..." }],
    details: {
      results: [
        {
          id: "title",
          question: "Which title?",
          options: ["A", "B"],
          multi: false,
          selectedOptions: ["A"],
        },
        {
          id: "extras",
          question: "Which extras?",
          options: ["x", "y", "z"],
          multi: true,
          selectedOptions: ["x", "z"],
          customInput: "and w",
        },
      ],
    },
  });
  expect(card.title).toBe("2 questions");
  expect(card.preview).toBe(
    "Which title?\n\u2192 A\n\nWhich extras?\n\u2192 x, z, and w",
  );
});

test("an answered omp 19 form shows each field's question and answer, not the raw JSON", () => {
  const card = askResultCard(
    { html: "<form>…</form>" },
    {
      content: [{ type: "text", text: 'User answers:\n{"tier": "fast"}' }],
      details: {
        answers: [
          { name: "tier", question: "Which tier?", answer: "Fast lane" },
          { name: "notes", question: "Notes", answer: "" },
        ],
      },
    },
  );
  expect(card).toEqual({
    title: "2 questions",
    preview: "Which tier?\n\u2192 Fast lane\n\nNotes\n\u2192 no answer",
  });
});

test("a single answered question titles the card with the question", () => {
  const card = askResultCard(undefined, {
    content: [{ type: "text", text: "User provided custom input: ssh key" }],
    details: {
      question: "Which way?",
      options: ["Authorize", "Bastion"],
      multi: false,
      selectedOptions: [],
      customInput: "ssh key",
    },
  });
  expect(card).toEqual({
    title: "Which way?",
    preview: "Which way?\n\u2192 ssh key",
  });
});

test("an ask result with no details (a phone answer, a cancel) shows the call's questions and the output", () => {
  const args = { questions: [{ question: "One?" }, { question: "Two?" }] };
  expect(
    askResultCard(args, { content: [{ type: "text", text: "a\nb" }] }),
  ).toEqual({
    title: "2 questions",
    preview: "One?\n\u2192 a\n\nTwo?\n\u2192 b",
  });
  expect(
    askResultCard(
      { questions: [{ question: "Go?" }] },
      {
        content: [{ type: "text", text: "Ask tool was cancelled by the user" }],
      },
    ),
  ).toEqual({
    title: "Go?",
    preview: "Go?\n\nAsk tool was cancelled by the user",
  });
});
