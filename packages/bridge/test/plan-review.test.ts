import { expect, test } from "bun:test";
import type {
  PlanReviewChoice,
  PlanReviewOption,
  PlanReviewRequestedEvent,
} from "@oh-my-pi/pi-coding-agent";
import type {
  InteractionPayload,
  InteractionResponse,
} from "@omp-remote/protocol";
import type { InteractionRaiser } from "../src/interactions";
import {
  type PlanReviewHost,
  PlanReviewRelay,
  planReviewAnswer,
  planReviewPayload,
} from "../src/plan-review";

const OPTIONS: PlanReviewOption[] = [
  { id: "execute", label: "Approve and execute", disabled: false },
  { id: "compact", label: "Approve and compact context", disabled: false },
  { id: "keep", label: "Approve and keep context (12k)", disabled: false },
  { id: "refine", label: "Refine plan", disabled: false },
  { id: "save", label: "Save plan", disabled: false },
];

const review = (
  disabled: PlanReviewChoice[] = [],
): PlanReviewRequestedEvent => ({
  type: "plan_review_requested",
  reviewId: "r1",
  sessionId: "s1",
  title: "add caching",
  planFilePath: "local://PLAN.md",
  planContent: "1. Add a cache\n2. Test it\n",
  options: OPTIONS.map((option) => ({
    ...option,
    disabled: disabled.includes(option.id),
  })),
});

/** The phone: records each question; `answer` replies to the latest. */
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

/** omp: takes a choice while `open`, refusing what `refuse` names. */
function host(refuse: PlanReviewChoice[] = []) {
  const resolved: { choice: PlanReviewChoice; feedback?: string }[] = [];
  let open: PlanReviewRequestedEvent | undefined = review();
  const omp: PlanReviewHost = {
    resolvePlanReview: (reviewId, choice, input) => {
      if (open?.reviewId !== reviewId || refuse.includes(choice)) return false;
      resolved.push({ choice, ...input });
      open = undefined;
      return true;
    },
    getPendingPlanReview: () => open,
  };
  return { omp, resolved };
}

test("the phone is asked with the plan, one option per enabled approval or save, and a refine hint", () => {
  expect(planReviewPayload(review(["compact"]))).toEqual({
    kind: "ask",
    questions: [
      {
        question:
          "Review plan: add caching. Answer with feedback to refine it.",
        context: "1. Add a cache\n2. Test it",
        contextFormat: "markdown",
        options: [
          { label: "Approve and execute" },
          { label: "Approve and keep context (12k)" },
          { label: "Save plan" },
        ],
      },
    ],
  });
  const noRefine = planReviewPayload(review(["refine"]));
  if (noRefine.kind !== "ask") throw new Error("not an ask");
  expect(noRefine.questions[0]?.question).not.toContain("refine");
  // A plan review has no "Chat about this": the phone offers no Skip.
  expect(noRefine.skipLabel).toBeUndefined();
});

test("an option label picks its choice; other text refines, when refine is offered", () => {
  expect(planReviewAnswer(review(), "Approve and execute")).toEqual({
    choice: "execute",
  });
  expect(planReviewAnswer(review(), "  Split step 2  ")).toEqual({
    choice: "refine",
    input: { feedback: "Split step 2" },
  });
  // A disabled option's label is feedback, not that choice.
  expect(
    planReviewAnswer(review(["compact"]), "Approve and compact context"),
  ).toEqual({
    choice: "refine",
    input: { feedback: "Approve and compact context" },
  });
  expect(planReviewAnswer(review(["refine"]), "Split step 2")).toBeUndefined();
  expect(planReviewAnswer(review(), "   ")).toBeUndefined();
  expect(planReviewAnswer(review(), undefined)).toBeUndefined();
});

test("the phone's answer resolves the review", async () => {
  const relay = new PlanReviewRelay(() => {});
  const phone = new Phone();
  const { omp, resolved } = host();
  relay.ask(review(), phone, omp);
  relay.ask(review(), phone, omp);
  expect(phone.asked.map((a) => a.id)).toEqual(["plan-r1-1"]);
  phone.asked[0]?.reply({ kind: "ask", answers: ["Split step 2"] });
  await Promise.resolve();
  expect(resolved).toEqual([{ choice: "refine", feedback: "Split step 2" }]);
});

test("an answer omp does not take is asked again while the review waits", async () => {
  const relay = new PlanReviewRelay(() => {});
  const phone = new Phone();
  const { omp, resolved } = host(["save"]);
  relay.ask(review(), phone, omp);
  phone.asked[0]?.reply({ kind: "ask", answers: ["Save plan"] });
  await Promise.resolve();
  expect(phone.asked.map((a) => a.id)).toEqual(["plan-r1-1", "plan-r1-2"]);
  phone.asked[1]?.reply({ kind: "ask", answers: ["Approve and execute"] });
  await Promise.resolve();
  expect(resolved).toEqual([{ choice: "execute" }]);
});

test("Save keeps the review open, so the phone is asked again", async () => {
  const relay = new PlanReviewRelay(() => {});
  const phone = new Phone();
  const saved: PlanReviewChoice[] = [];
  relay.ask(review(), phone, {
    resolvePlanReview: (_id, choice) => saved.push(choice) > 0,
    getPendingPlanReview: () => review(),
  });
  phone.asked[0]?.reply({ kind: "ask", answers: ["Save plan"] });
  await Promise.resolve();
  expect(saved).toEqual(["save"]);
  expect(phone.asked.map((a) => a.id)).toEqual(["plan-r1-1", "plan-r1-2"]);
});

test("a review closed at the desk withdraws the phone's question", async () => {
  const relay = new PlanReviewRelay(() => {});
  const phone = new Phone();
  const { omp, resolved } = host();
  relay.ask(review(), phone, omp);
  relay.resolved("r1");
  expect(phone.asked[0]?.signal?.aborted).toBe(true);
  await Promise.resolve();
  expect(resolved).toEqual([]);
  expect(phone.asked).toHaveLength(1);
});

test("a bridge that attaches again asks again, and the old question is withdrawn", () => {
  const relay = new PlanReviewRelay(() => {});
  const first = new Phone();
  const second = new Phone();
  const { omp } = host();
  relay.ask(review(), first, omp);
  relay.ask(review(), second, omp);
  expect(first.asked[0]?.signal?.aborted).toBe(true);
  expect(second.asked.map((a) => a.id)).toEqual(["plan-r1-2"]);
});

test("a failing omp is reported, never thrown", async () => {
  let errors = 0;
  const relay = new PlanReviewRelay(() => errors++);
  const phone = new Phone();
  relay.ask(review(), phone, {
    resolvePlanReview: () => {
      throw new Error("boom");
    },
    getPendingPlanReview: () => undefined,
  });
  phone.asked[0]?.reply({ kind: "ask", answers: ["Approve and execute"] });
  await Promise.resolve();
  expect(errors).toBe(1);
});
