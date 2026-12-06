import { expect, test } from "bun:test";
import type {
  ExtensionApprovalAnswer,
  ToolApprovalRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type {
  InteractionPayload,
  InteractionResponse,
} from "@omp-remote/protocol";
import type { InteractionRaiser } from "../src/interactions";
import {
  type ToolApprovalHost,
  ToolApprovalRelay,
  toolApprovalPayload,
} from "../src/tool-approvals";

/** A `bash` approval under `always-ask`: no session choice, no grants. */
const approval = (): ToolApprovalRequestedEvent => ({
  type: "tool_approval_requested",
  sessionId: "s1",
  approvalId: "a1",
  toolCallId: "c1",
  toolName: "bash",
  approvalMode: "always-ask",
  prompt: {
    full: "Allow tool: bash\nReason: cleanup\nCommand:\nrm -rf build",
    compact: "Allow tool: bash\nReason: cleanup\nCommand: rm -rf build",
  },
  safetyChecks: false,
  answerable: true,
});

/** The phone: records each card; `reply` answers it. */
class Phone implements InteractionRaiser {
  readonly asked: {
    id: string;
    payload: InteractionPayload;
    signal: AbortSignal | undefined;
    reply: (response: InteractionResponse | undefined) => void;
  }[] = [];
  raiseInteraction(
    id: string,
    payload: InteractionPayload,
    signal?: AbortSignal,
  ): Promise<InteractionResponse | undefined> {
    const { promise, resolve } = Promise.withResolvers<
      InteractionResponse | undefined
    >();
    signal?.addEventListener("abort", () => resolve(undefined), {
      once: true,
    });
    this.asked.push({ id, payload, signal, reply: resolve });
    return promise;
  }
}

/** omp: takes an answer while the approval is open, refusing the first
 *  `refusals` of them as a call being aborted would. */
function host(refusals = 0) {
  const answers: ExtensionApprovalAnswer[] = [];
  let open: ToolApprovalRequestedEvent | undefined = approval();
  let refuse = refusals;
  const omp: ToolApprovalHost = {
    resolveToolApproval: (approvalId, answer) => {
      if (open?.approvalId !== approvalId) return false;
      if (refuse-- > 0) return false;
      answers.push(answer);
      open = undefined;
      return true;
    },
    getPendingToolApprovals: () => (open ? [open] : []),
  };
  return { omp, answers };
}

test("a prompt without grants offers Approve, its session choice when it has one, and Deny", () => {
  expect(toolApprovalPayload(approval())).toEqual({
    kind: "approval",
    tool: "bash",
    reason: "Reason: cleanup\nCommand:\nrm -rf build",
    choices: ["Approve", "Deny"],
    decisions: ["allow", "deny"],
    terminal: true,
  });
  const session = toolApprovalPayload({
    ...approval(),
    prompt: {
      full: "Allow tool: bash",
      compact: "Allow tool: bash",
      session: "Approve bash for this session",
    },
  });
  expect(session).toEqual({
    kind: "approval",
    tool: "bash",
    choices: ["Approve", "Approve bash for this session", "Deny"],
    decisions: ["allow", "allow", "deny"],
    terminal: true,
  });
});

test("an answer omp does not take is asked again while the approval waits", async () => {
  const relay = new ToolApprovalRelay(() => {});
  const phone = new Phone();
  const { omp, answers } = host(1);
  relay.ask(approval(), phone, omp);
  relay.ask(approval(), phone, omp);
  expect(phone.asked.map((a) => a.id)).toEqual(["approval-a1-1"]);
  phone.asked[0]?.reply({ kind: "approval", decision: "allow" });
  await Promise.resolve();
  expect(phone.asked.map((a) => a.id)).toEqual([
    "approval-a1-1",
    "approval-a1-2",
  ]);
  phone.asked[1]?.reply({ kind: "approval", decision: "deny" });
  await Promise.resolve();
  expect(answers).toEqual(["deny"]);
});

test("a bridge that attaches again asks again, and the old card is withdrawn", () => {
  const relay = new ToolApprovalRelay(() => {});
  const first = new Phone();
  const second = new Phone();
  const { omp } = host();
  relay.ask(approval(), first, omp);
  relay.ask(approval(), second, omp);
  expect(first.asked[0]?.signal?.aborted).toBe(true);
  expect(second.asked.map((a) => a.id)).toEqual(["approval-a1-2"]);
});

test("a failing omp is reported, never thrown", async () => {
  let errors = 0;
  const relay = new ToolApprovalRelay(() => errors++);
  const phone = new Phone();
  relay.ask(approval(), phone, {
    resolveToolApproval: () => {
      throw new Error("boom");
    },
    getPendingToolApprovals: () => [],
  });
  phone.asked[0]?.reply({ kind: "approval", decision: "allow" });
  await Promise.resolve();
  expect(errors).toBe(1);
});
