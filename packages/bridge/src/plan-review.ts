import type {
  PlanReviewChoice,
  PlanReviewRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type { InteractionPayload } from "@omp-remote/protocol";
import type { InteractionRaiser } from "./interactions";

/**
 * omp's interactive plan review (18.10.4+) on the phone, in both modes. The
 * review is a TUI overlay; omp 19.4.10+ mirrors it to Collab guests as a
 * select, which cannot carry Refine feedback, so the Collab translator leaves
 * that mirror unanswered and this is the one question the phone gets (in
 * Collab the host-agent routes its answer here, not to the room). The
 * bridge asks the phone an `ask` question: the plan, one option per enabled
 * choice, and free text as feedback that refines the plan. The answer goes
 * back through `ctx.resolvePlanReview`; a review closed anywhere withdraws
 * the question.
 */

/** The slice of omp's `ExtensionContext` that answers a plan review. */
export interface PlanReviewHost {
  resolvePlanReview(
    reviewId: string,
    choice: PlanReviewChoice,
    input?: { feedback?: string },
  ): boolean;
  getPendingPlanReview(): PlanReviewRequestedEvent | undefined;
}

/** The phone's question for `review`: the plan above it, then the choices.
 *  `refine` is not an option: it needs feedback, which the answer box
 *  carries. */
export function planReviewPayload(
  review: PlanReviewRequestedEvent,
): InteractionPayload {
  const options = review.options
    .filter((option) => !option.disabled && option.id !== "refine")
    .map((option) => ({ label: option.label }));
  const refinable = review.options.some(
    (option) => option.id === "refine" && !option.disabled,
  );
  const plan = review.planContent.trim();
  return {
    kind: "ask",
    questions: [
      {
        question: `Review plan: ${review.title}${refinable ? ". Answer with feedback to refine it." : ""}`,
        ...(options.length > 0 ? { options } : {}),
        ...(plan === ""
          ? {}
          : { context: plan, contextFormat: "markdown" as const }),
      },
    ],
  };
}

/** The choice the phone's answer stands for: an enabled option's label, else
 *  non-blank text as refine feedback when the review offers refine. */
export function planReviewAnswer(
  review: PlanReviewRequestedEvent,
  answer: string | undefined,
): { choice: PlanReviewChoice; input?: { feedback: string } } | undefined {
  if (answer === undefined) return undefined;
  const picked = review.options.find(
    (option) =>
      !option.disabled && option.id !== "refine" && option.label === answer,
  );
  if (picked) return { choice: picked.id };
  const feedback = answer.trim();
  const refinable = review.options.some(
    (option) => option.id === "refine" && !option.disabled,
  );
  return refinable && feedback.length > 0
    ? { choice: "refine", input: { feedback } }
    : undefined;
}

/** Tracks the plan reviews asked on the phone, one question per review. */
export class PlanReviewRelay {
  readonly #open = new Map<
    string,
    { raiser: InteractionRaiser; controller: AbortController }
  >();
  readonly #onError: () => void;
  /** Numbers each question, so one asked again is a new one on the phone. */
  #asked = 0;

  /** `onError` reports a failed answer; it never reaches omp. */
  constructor(onError: () => void) {
    this.#onError = onError;
  }

  /**
   * Ask the phone about `review` through `raiser`, once per raiser (a bridge
   * that attaches again asks again). The answer resolves the review in
   * `host`; one that leaves it open (no choice matched, omp refused it, or
   * Save, which only writes the plan) is asked again while it still waits.
   */
  ask(
    review: PlanReviewRequestedEvent,
    raiser: InteractionRaiser,
    host: PlanReviewHost,
  ): void {
    const { reviewId } = review;
    if (this.#open.get(reviewId)?.raiser === raiser) return;
    this.#open.get(reviewId)?.controller.abort();
    const entry = { raiser, controller: new AbortController() };
    this.#open.set(reviewId, entry);
    void raiser
      .raiseInteraction(
        `plan-${reviewId}-${++this.#asked}`,
        planReviewPayload(review),
        entry.controller.signal,
      )
      .then((response) => {
        if (this.#open.get(reviewId) === entry) this.#open.delete(reviewId);
        if (response?.kind !== "ask") return;
        try {
          const answer = planReviewAnswer(review, response.answers[0]);
          if (
            answer &&
            host.resolvePlanReview(reviewId, answer.choice, answer.input) &&
            answer.choice !== "save"
          )
            return;
          const pending = host.getPendingPlanReview();
          if (pending?.reviewId === reviewId) this.ask(pending, raiser, host);
        } catch {
          this.#onError();
        }
      });
  }

  /** The review closed (answered anywhere, dismissed, replaced): withdraw
   *  the phone's question. */
  resolved(reviewId: string): void {
    this.#open.get(reviewId)?.controller.abort();
    this.#open.delete(reviewId);
  }
}
