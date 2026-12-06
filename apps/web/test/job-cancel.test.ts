import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { JobRow } from "@omp-remote/protocol";
import { flushSync, mount, tick, unmount } from "svelte";
import { emptyTranscript, reduceTranscript } from "../src/core/transcript";
import JobsStrip from "../src/ui/conversation/JobsStrip.svelte";
import { AgentViewState } from "../src/ui/conversation/agent-view.svelte";
import type { JobsStripProps } from "../src/ui/conversation/running-work";
import { reactiveStripProps } from "./fixtures/jobs-strip.svelte";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

const mounted: object[] = [];
afterEach(() => {
  for (const instance of mounted.splice(0)) void unmount(instance);
  flushSync();
  document.body.replaceChildren();
});

const BUILD: JobRow = {
  id: "j1",
  type: "bash",
  label: "build",
  status: "running",
  startMs: Date.now(),
};

/** The strip over a session running `BUILD`; `cancelled` records what it asked the host to stop. */
function strip(options: { controls: string[]; withHandler?: boolean }) {
  const cancelled: { sessionId: string; jobId: string }[] = [];
  const handlers: JobsStripProps["handlers"] = {
    onOverlay: () => ({ dismiss: () => {} }),
    ...(options.withHandler === false
      ? {}
      : {
          onCancelJob: async (sessionId: string, jobId: string) => {
            cancelled.push({ sessionId, jobId });
            return true;
          },
        }),
  };
  const transcript = emptyTranscript();
  transcript.jobs = { running: [BUILD], recent: 0 };
  const target = document.createElement("div");
  document.body.append(target);
  const agentView = new AgentViewState(() => ({ dismiss: () => {} }));
  const { props, setTranscript } = reactiveStripProps({
    transcript,
    ended: false,
    turn: true,
    visible: true,
    agentView,
    sessionId: "s1",
    controls: new Set(options.controls),
    handlers,
  });
  mounted.push(mount(JobsStrip, { target, props }));
  flushSync();
  return { target, cancelled, setTranscript };
}

function cancelButton(target: ParentNode): HTMLButtonElement | null {
  return target.querySelector<HTMLButtonElement>(
    'button[aria-label="Stop job build"]',
  );
}

/** A first open mounts Hardpoint's dialog layers, then opens them one update later. */
async function opened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

function confirmButton(): HTMLButtonElement {
  const found = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((node) => node.textContent?.trim() === "Stop job");
  if (!found) throw new Error("no Stop job button");
  return found;
}

test("a running job shows Stop only when the session's controls list cancelJob", () => {
  expect(cancelButton(strip({ controls: ["setMode"] }).target)).toBeNull();
  document.body.replaceChildren();
  // An app with no handler for it offers none either.
  expect(
    cancelButton(strip({ controls: ["cancelJob"], withHandler: false }).target),
  ).toBeNull();
  document.body.replaceChildren();
  const { target } = strip({ controls: ["cancelJob"] });
  expect(cancelButton(target)?.textContent?.trim()).toBe("Stop");
});

test("Stop asks first, and only the second tap sends the cancel for that job", async () => {
  const { target, cancelled } = strip({ controls: ["cancelJob"] });
  cancelButton(target)?.click();
  await opened();
  expect(cancelled).toEqual([]);
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain("Stop this job?");
  expect(dialog?.textContent).toContain("build stops now.");

  confirmButton().click();
  await tick();
  expect(cancelled).toEqual([{ sessionId: "s1", jobId: "j1" }]);
});

test("a job stopped from here reads Stopped, not Done, once the host's list drops it", async () => {
  const { target, setTranscript } = strip({ controls: ["cancelJob"] });
  cancelButton(target)?.click();
  await opened();
  confirmButton().click();
  await tick();
  const after = emptyTranscript();
  after.jobs = { running: [], recent: 1 };
  setTranscript(after);
  flushSync();
  const line = target.querySelector(".tile-line");
  expect(line?.textContent).toContain("Stopped");
  expect(line?.textContent).not.toContain("Done");
});

test("a job that ends on its own, without a Stop, still reads Done", () => {
  const { target, setTranscript } = strip({ controls: ["cancelJob"] });
  const after = emptyTranscript();
  after.jobs = { running: [], recent: 1 };
  setTranscript(after);
  flushSync();
  expect(target.querySelector(".tile-line")?.textContent).toContain("Done");
});

test("dismissing the question cancels nothing", async () => {
  const { target, cancelled } = strip({ controls: ["cancelJob"] });
  cancelButton(target)?.click();
  await opened();
  const dismiss = [
    ...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ].find((node) => node.textContent?.trim() === "Cancel");
  dismiss?.click();
  await tick();
  expect(cancelled).toEqual([]);
});

test("a job that already ended shows the host's sentence as a row in the conversation", () => {
  const transcript = emptyTranscript();
  reduceTranscript(transcript, {
    t: "controlError",
    sessionId: "s1",
    action: "cancelJob",
    code: "control-failed",
    message: "That job already ended.",
  });
  expect(transcript.entries.map((e) => e.kind === "message" && e.text)).toEqual(
    ["That job already ended."],
  );
});
