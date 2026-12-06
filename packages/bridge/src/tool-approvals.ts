import type {
  ExtensionApprovalAnswer,
  ExtensionApprovalPrompt,
  ToolApprovalRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type {
  InteractionPayload,
  InteractionResponse,
} from "@omp-remote/protocol";
import type { InteractionRaiser } from "./interactions";

/**
 * omp's own tool approvals (19.4.3+) on the phone, for an IPC-feed session.
 * Under Collab omp mirrors its dialog to the room, so the bridge leaves those
 * alone. The phone gets an approval card with omp's choices, labelled as omp
 * labels them for a host without its dialog, and its pick goes back through
 * `ctx.resolveToolApproval`: the first answer wins, at the desk or on the
 * phone. An approval closed anywhere withdraws the card.
 */

/** The slice of omp's `ExtensionContext` that answers a tool approval. */
export interface ToolApprovalHost {
  resolveToolApproval(
    approvalId: string,
    answer: ExtensionApprovalAnswer,
  ): boolean;
  getPendingToolApprovals(): ToolApprovalRequestedEvent[];
}

/** omp's one denying label. */
const DENY_LABEL = "Deny";

/**
 * The answers `prompt` offers, each with its label, in omp's order
 * (`approvalChoiceLabels` in 19.4.3 `tools/approval.ts`): each grant for this
 * session, each grant across sessions, this call only (`Approve Once` beside
 * grants, else `Approve`), the session choice when offered, and `Deny`.
 */
export function approvalChoices(
  prompt: ExtensionApprovalPrompt,
): { label: string; answer: ExtensionApprovalAnswer }[] {
  const grants = prompt.grants ?? [];
  return [
    ...grants.map((grant) => ({
      label: grant.label,
      answer: { grant: grant.scope, always: false },
    })),
    ...grants.map((grant) => ({
      label: grant.alwaysLabel,
      answer: { grant: grant.scope, always: true },
    })),
    {
      label: grants.length > 0 ? "Approve Once" : "Approve",
      answer: "once" as const,
    },
    ...(prompt.session
      ? [{ label: prompt.session, answer: "session" as const }]
      : []),
    { label: DENY_LABEL, answer: "deny" as const },
  ];
}

/** The phone's card for `event`: the tool, the prompt's details under its
 *  `Allow tool: <name>` title line, and omp's choices. omp's dialog asks at
 *  the desk at the same time. */
export function toolApprovalPayload(
  event: ToolApprovalRequestedEvent,
): InteractionPayload {
  const [, ...details] = event.prompt.full.split("\n");
  const reason = details.join("\n").trim();
  const choices = approvalChoices(event.prompt);
  return {
    kind: "approval",
    tool: event.toolName,
    ...(reason === "" ? {} : { reason }),
    choices: choices.map((choice) => choice.label),
    decisions: choices.map((choice) =>
      choice.answer === "deny" ? "deny" : "allow",
    ),
    terminal: true,
  };
}

/**
 * The answer the phone's reply stands for: the picked choice when `prompt`
 * offers it and it does what `decision` says, else this call only or a deny
 * by `decision` alone. `undefined` for a reply that is no approval.
 */
export function toolApprovalAnswer(
  prompt: ExtensionApprovalPrompt,
  response: InteractionResponse,
): ExtensionApprovalAnswer | undefined {
  if (response.kind !== "approval") return undefined;
  const deny = response.decision === "deny";
  const picked = approvalChoices(prompt).find(
    (choice) => choice.label === response.choice,
  );
  if (picked && (picked.answer === "deny") === deny) return picked.answer;
  return deny ? "deny" : "once";
}

/** Tracks the approvals asked on the phone, one card per approval. */
export class ToolApprovalRelay {
  readonly #open = new Map<
    string,
    { raiser: InteractionRaiser; controller: AbortController }
  >();
  readonly #onError: () => void;
  /** Numbers each card, so one asked again is a new one on the phone. */
  #asked = 0;

  /** `onError` reports a failed answer; it never reaches omp. */
  constructor(onError: () => void) {
    this.#onError = onError;
  }

  /**
   * Ask the phone about `approval` through `raiser`, once per raiser (a
   * bridge that attaches again asks again). The card is withdrawn when the
   * call's `signal` aborts. The answer resolves the approval in `host`; one
   * omp does not take while the approval still waits is asked again.
   */
  ask(
    approval: ToolApprovalRequestedEvent,
    raiser: InteractionRaiser,
    host: ToolApprovalHost,
  ): void {
    const { approvalId, signal } = approval;
    if (this.#open.get(approvalId)?.raiser === raiser) return;
    this.#open.get(approvalId)?.controller.abort();
    const entry = { raiser, controller: new AbortController() };
    this.#open.set(approvalId, entry);
    void raiser
      .raiseInteraction(
        `approval-${approvalId}-${++this.#asked}`,
        toolApprovalPayload(approval),
        signal
          ? AbortSignal.any([entry.controller.signal, signal])
          : entry.controller.signal,
      )
      .then((response) => {
        if (this.#open.get(approvalId) === entry) this.#open.delete(approvalId);
        if (response === undefined) return;
        try {
          const answer = toolApprovalAnswer(approval.prompt, response);
          if (answer && host.resolveToolApproval(approvalId, answer)) return;
          const pending = host
            .getPendingToolApprovals()
            .find((open) => open.approvalId === approvalId);
          if (pending) this.ask(pending, raiser, host);
        } catch {
          this.#onError();
        }
      });
  }

  /** The approval closed (answered anywhere, aborted): withdraw the card. */
  resolved(approvalId: string): void {
    this.#open.get(approvalId)?.controller.abort();
    this.#open.delete(approvalId);
  }
}
