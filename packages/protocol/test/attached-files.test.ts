import { expect, test } from "bun:test";
import {
  MAX_FILE_BYTES,
  MAX_RESOURCE_BYTES,
  MAX_VIDEO_BYTES,
  maxResourceBytes,
} from "../src/frames";
import {
  type AttachedFile,
  attachedFileNote,
  normalizePromptText,
  withAttachedFiles,
} from "../src/messages";

const CLIP: AttachedFile = {
  kind: "video",
  path: "C:\\Users\\me\\AppData\\Local\\Temp\\omp-remote-uploads\\s1\\0b1c-clip.mp4",
  mimeType: "video/mp4",
  size: Math.round(12.3 * 1024 * 1024),
};
const REPORT: AttachedFile = {
  kind: "file",
  path: "/tmp/omp-remote-uploads/s1/9f2e-report.pdf",
  mimeType: "application/pdf",
  size: 2048,
};

test("a note names the file's kind, absolute path, type and size on one line", () => {
  expect(attachedFileNote(CLIP)).toBe(
    `[Attached video: ${CLIP.path} (video/mp4, 12.3 MB)]`,
  );
  expect(attachedFileNote(REPORT)).toBe(
    `[Attached file: ${REPORT.path} (application/pdf, 2.0 KB)]`,
  );
});

test("notes follow the text after a blank line, or stand alone without text", () => {
  expect(withAttachedFiles("look", [])).toBe("look");
  expect(withAttachedFiles("look", [CLIP, REPORT])).toBe(
    `look\n\n${attachedFileNote(CLIP)}\n${attachedFileNote(REPORT)}`,
  );
  expect(withAttachedFiles("  ", [REPORT])).toBe(attachedFileNote(REPORT));
});

test("normalizePromptText drops every trailing note of both kinds, so omp's echo matches the phone's text", () => {
  const phone = "what happens\r\nhere?  ";
  const echo = withAttachedFiles("what happens\nhere?", [
    REPORT,
    CLIP,
    REPORT,
    CLIP,
  ]);
  expect(normalizePromptText(echo)).toBe(normalizePromptText(phone));
  expect(normalizePromptText(withAttachedFiles("", [CLIP, REPORT]))).toBe("");
  // A note in the middle is the user's own text, not the host's.
  const typed = `${attachedFileNote(REPORT)}\nthen this`;
  expect(normalizePromptText(typed)).toBe(typed);
  // Only the trailing run goes: a typed note above the user's last line stays.
  const mixed = withAttachedFiles(`${attachedFileNote(CLIP)}\nmy words`, [
    REPORT,
  ]);
  expect(normalizePromptText(mixed)).toBe(
    `${attachedFileNote(CLIP)}\nmy words`,
  );
});

test("the size limit follows the type", () => {
  expect(maxResourceBytes("video/webm")).toBe(MAX_VIDEO_BYTES);
  expect(maxResourceBytes("image/png")).toBe(MAX_RESOURCE_BYTES);
  expect(maxResourceBytes("application/pdf")).toBe(MAX_FILE_BYTES);
  expect(maxResourceBytes("")).toBe(MAX_FILE_BYTES);
});
