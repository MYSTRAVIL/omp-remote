import { describe, expect, test } from "bun:test";
import {
  FailedTurn,
  REPLY_CUT_KIND,
  TURN_ERROR_KIND,
  TURN_ERROR_MAX,
  turnErrorText,
  turnErrorTitle,
} from "../src";

describe("turnErrorTitle", () => {
  // Texts omp recorded in real sessions.
  test.each([
    [
      `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."}}`,
      "Usage limit reached (429)",
    ],
    [
      "Codex error event: The usage limit has been reached (code=usage_limit_reached)",
      "Usage limit reached",
    ],
    [
      "Usage preflight blocked: reserve reached for anthropic/claude-opus-5-5:xhigh; reserve policy is fail-closed.",
      "Usage reserve reached",
    ],
    ["Refusal (bio)", "Refused (bio)"],
    [
      "Refusal (reasoning_extraction): This request was blocked as it seems to violate Anthropic's Terms of Service",
      "Refused (reasoning_extraction)",
    ],
    [
      "Codex error event: This content was flagged for possible cybersecurity risk.",
      "Refused",
    ],
    [
      "Anthropic stream error (overloaded_error): Overloaded",
      "Provider overloaded",
    ],
    [
      "The socket connection was closed unexpectedly before the response completed",
      "Connection to the provider failed",
    ],
    [
      "502 <html>\r\n<head><title>502 Bad Gateway</title></head>",
      "Provider error (502)",
    ],
    ["typesafe/jev-1.14.0 API error (402): {}", "Provider needs payment (402)"],
    [
      `400 {"type":"error","error":{"type":"invalid_request_error","message":"Extra inputs are not permitted"}}`,
      "Provider rejected the request (400)",
    ],
    ["Deadline exceeded", "Time limit reached"],
    [
      "Previous OMP process exited before completing the turn.",
      "omp closed during the turn",
    ],
    [
      "Retry budget exhausted after 3 retries: 529 Overloaded",
      "Provider overloaded (529)",
    ],
    [
      "Assistant returned empty stop after retry cap; try switching models",
      "The model sent no reply",
    ],
    ["Something new", "Turn failed"],
  ])("%s", (text, title) => {
    expect(turnErrorTitle(text)).toBe(title);
  });
});

describe("turnErrorText", () => {
  test("only a failed turn omp did not retry has one", () => {
    const failed = { stopReason: "error", errorMessage: "Refusal (bio)" };
    expect(turnErrorText(failed)).toBe("Refusal (bio)");
    expect(
      turnErrorText({ ...failed, retryRecovery: { status: "superseded" } }),
    ).toBeUndefined();
    expect(turnErrorText({ stopReason: "stop" })).toBeUndefined();
  });

  // omp's own texts (19.8.6).
  test.each([
    "Interrupted by user",
    "Stopped by parent agent",
    "Request was aborted",
    "The operation was aborted.",
    "Aborted after 2 retry attempts",
    "__omp.silent_abort__",
    "TTSR matched rule: no-any",
    "Streaming edit preview failed",
    undefined,
  ])("a turn aborted with %p did not fail", (errorMessage) => {
    expect(
      turnErrorText({ stopReason: "aborted", errorMessage }),
    ).toBeUndefined();
  });

  test.each([
    "Deadline exceeded",
    "Previous OMP process exited before completing the turn.",
    "Cost cap reached: this session spent $5.02 of its $5.00 cap.",
  ])("a turn cut off with %p failed", (errorMessage) => {
    expect(turnErrorText({ stopReason: "aborted", errorMessage })).toBe(
      errorMessage,
    );
  });

  test("a failure without a message still says so", () => {
    expect(turnErrorText({ stopReason: "error" })).toBe(
      "The model request failed without a message.",
    );
  });

  test("a provider's whole error page is cut", () => {
    const text = turnErrorText({
      stopReason: "error",
      errorMessage: `502 ${"x".repeat(10_000)}`,
    });
    expect(text).toHaveLength(TURN_ERROR_MAX);
  });
});

describe("FailedTurn", () => {
  const EMPTY = "Assistant returned empty stop after retry cap";

  test("a retry given up on a message without an error shows omp's last word under it", () => {
    const failed = new FailedTurn();
    failed.ended("assistant-5", { stopReason: "stop" }, 5);
    failed.retryEnded(false, EMPTY);
    expect(failed.take()).toEqual({
      msgId: "assistant-5:error",
      kind: TURN_ERROR_KIND,
      text: EMPTY,
      at: 5,
    });
    expect(failed.take()).toBeUndefined();
  });

  test("a cancelled retry adds nothing, and a message's own error stays its words", () => {
    const failed = new FailedTurn();
    failed.ended("assistant-5", { stopReason: "stop" }, 5);
    failed.retryEnded(false, "Retry cancelled");
    expect(failed.take()).toBeUndefined();

    failed.ended(
      "assistant-6",
      { stopReason: "error", errorMessage: "529 Overloaded" },
      6,
    );
    failed.retryStarted();
    expect(failed.take()).toBeUndefined();
    failed.retryEnded(false, "Retry cancelled");
    expect(failed.take()?.text).toBe("529 Overloaded");
  });

  test("a reply cut off at the output limit says so, unless omp went on", () => {
    const cut = {
      stopReason: "length",
      content: [{ type: "text", text: "Half of" }],
    };
    const failed = new FailedTurn();
    failed.ended("assistant-5", cut, 5);
    expect(failed.take()).toEqual({
      msgId: "assistant-5:cut",
      kind: REPLY_CUT_KIND,
      text: "The reply was cut off at the model's output limit.",
      at: 5,
    });
    failed.ended("assistant-6", cut, 6);
    failed.resumed();
    expect(failed.take()).toBeUndefined();
  });
});
