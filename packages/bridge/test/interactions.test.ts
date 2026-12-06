import { expect, test } from "bun:test";
import type {
  InteractionPayload,
  InteractionResponse,
} from "@omp-remote/protocol";
import { type InteractionRaiser, runShadowAsk } from "../src/interactions";

/** A fake client: answers each raise with the next preset reply; once they
 *  run out, never (until aborted). */
class FakeRaiser implements InteractionRaiser {
  readonly raised: { id: string; payload: InteractionPayload }[] = [];
  aborted = false;
  readonly #replies: InteractionResponse[];

  constructor(...replies: InteractionResponse[]) {
    this.#replies = replies;
  }

  raiseInteraction(
    id: string,
    payload: InteractionPayload,
    signal?: AbortSignal,
  ): Promise<InteractionResponse | undefined> {
    this.raised.push({ id, payload });
    const reply = this.#replies.shift();
    if (reply) return Promise.resolve(reply);
    const { promise, resolve } = Promise.withResolvers<
      InteractionResponse | undefined
    >();
    signal?.addEventListener(
      "abort",
      () => {
        this.aborted = true;
        resolve(undefined);
      },
      { once: true },
    );
    return promise;
  }
}

const payload: InteractionPayload = {
  kind: "ask",
  questions: [{ question: "Pick a letter" }],
};

/** A remote answer from an `ask` reply; anything else is no answer. */
function letters(response: InteractionResponse): { text: string } | undefined {
  return response.kind === "ask"
    ? { text: response.answers.join(",") }
    : undefined;
}

test("shadow ask returns the phone answer when only the client answers", async () => {
  const raiser = new FakeRaiser({ kind: "ask", answers: ["B"] });
  const result = await runShadowAsk({
    id: "i1",
    remote: { raiser, payload, answer: letters },
  });
  expect(result).toEqual({ text: "B" });
  expect(raiser.raised).toEqual([{ id: "i1", payload }]);
});

test("shadow ask asks again with the same request when a reply is no answer", async () => {
  const raiser = new FakeRaiser(
    { kind: "approval", decision: "allow" },
    { kind: "ask", answers: ["C"] },
  );
  const result = await runShadowAsk({
    id: "i5",
    remote: { raiser, payload, answer: letters },
  });
  expect(result).toEqual({ text: "C" });
  expect(raiser.raised).toEqual([
    { id: "i5", payload },
    { id: "i5", payload },
  ]);
});

test("shadow ask returns the desk answer and aborts the phone when local wins", async () => {
  const raiser = new FakeRaiser();
  const result = await runShadowAsk({
    id: "i2",
    remote: { raiser, payload, answer: letters },
    invokeLocal: () => Promise.resolve({ text: "desk" }),
  });
  expect(result).toEqual({ text: "desk" });
  expect(raiser.aborted).toBe(true);
});

test("shadow ask rejects when the turn is aborted", async () => {
  const controller = new AbortController();
  const raiser = new FakeRaiser();
  const pending = runShadowAsk({
    id: "i3",
    remote: { raiser, payload, answer: letters },
    signal: controller.signal,
  });
  controller.abort();
  await expect(pending).rejects.toThrow(/aborted/);
  expect(raiser.aborted).toBe(true);
});

test("shadow ask rejects when there is neither a local nor a remote answerer", async () => {
  await expect(runShadowAsk({ id: "i4" })).rejects.toThrow();
});
