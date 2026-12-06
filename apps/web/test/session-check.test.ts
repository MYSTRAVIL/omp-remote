import { expect, test } from "bun:test";
import {
  type RenewalHost,
  checkSession,
  renewSession,
  renewSignIn,
  renewalDue,
} from "../src/core/session-check";

interface Seen {
  url: string;
  method: string;
  authorization: string | null;
}

/** A `fetch` double and the requests it has seen. */
interface FetchDouble {
  fetch: typeof fetch;
  seen: Seen[];
}

/**
 * A `fetch` that answers every request with `status` (and `body`, as JSON, when
 * given) and records the request.
 */
function answering(status: number, body?: unknown): FetchDouble {
  const seen: Seen[] = [];
  const fake = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    seen.push({
      url: String(input),
      method: init?.method ?? "GET",
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
    });
  };
  return { fetch: fake as typeof fetch, seen };
}

/** A session token as the relay mints one, signature aside: only the payload is read. */
function tokenIssued(iatSec: number, expSec: number): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: "c", uv: true, iat: iatSec, exp: expSec }),
  ).toString("base64url");
  return `${payload}.signature`;
}

test("asks /auth/session with the token as a bearer", async () => {
  const deps = answering(204);
  expect(
    await checkSession({ baseUrl: "https://relay.test", ...deps }, "tok"),
  ).toBe("valid");
  expect(deps.seen).toEqual([
    {
      url: "https://relay.test/auth/session",
      method: "GET",
      authorization: "Bearer tok",
    },
  ]);
});

test("only a 401 is a refusal", async () => {
  expect(await checkSession({ baseUrl: "", ...answering(401) }, "tok")).toBe(
    "invalid",
  );
});

test("an aggregator without the route, or a failing one, gives no answer", async () => {
  // 404: an aggregator that predates the route, or runs without sign-in.
  for (const status of [404, 405, 500, 502])
    expect(
      await checkSession({ baseUrl: "", ...answering(status) }, "tok"),
    ).toBe("unknown");
});

test("a network error gives no answer", async () => {
  const failing = (async () => {
    throw new TypeError("network down");
  }) as unknown as typeof fetch; // test double for the fetch signature
  expect(await checkSession({ baseUrl: "", fetch: failing }, "tok")).toBe(
    "unknown",
  );
});

test("renewing posts to /auth/session/renew with the token as a bearer and takes the fresh token from a 200", async () => {
  const deps = answering(200, { token: "fresh" });
  expect(
    await renewSession({ baseUrl: "https://relay.test", ...deps }, "tok"),
  ).toEqual({ status: "renewed", token: "fresh" });
  expect(deps.seen).toEqual([
    {
      url: "https://relay.test/auth/session/renew",
      method: "POST",
      authorization: "Bearer tok",
    },
  ]);
});

test("a renewal refused with 401 is invalid; a relay without the route (404, 405) is unsupported; any other answer is no answer", async () => {
  const renew = (status: number, body?: unknown) =>
    renewSession({ baseUrl: "", ...answering(status, body) }, "tok");
  expect(await renew(401)).toEqual({ status: "invalid" });
  expect(await renew(404)).toEqual({ status: "unsupported" });
  expect(await renew(405)).toEqual({ status: "unsupported" });
  for (const status of [500, 502, 204])
    expect(await renew(status)).toEqual({ status: "unknown" });
  // A 200 that carries no usable token is no renewal.
  for (const body of [undefined, {}, { token: "" }, { token: 7 }, []])
    expect(await renew(200, body)).toEqual({ status: "unknown" });

  const failing = (async () => {
    throw new TypeError("network down");
  }) as unknown as typeof fetch; // test double for the fetch signature
  expect(await renewSession({ baseUrl: "", fetch: failing }, "tok")).toEqual({
    status: "unknown",
  });
});

test("a sign-in is due for renewal once less than half its lifetime remains, and past its expiry", () => {
  const issued = 1_000_000;
  const expires = issued + 3_600_000; // an hour
  expect(renewalDue(issued, expires, issued)).toBe(false);
  expect(renewalDue(issued, expires, issued + 1_799_999)).toBe(false);
  expect(renewalDue(issued, expires, issued + 1_800_001)).toBe(true);
  expect(renewalDue(issued, expires, expires + 1)).toBe(true);

  // The same rule at the remember-me lifetime: half of 30 days, not of an hour.
  const month = 30 * 24 * 3_600_000;
  expect(renewalDue(issued, issued + month, issued + 3_600_000)).toBe(false);
  expect(renewalDue(issued, issued + month, issued + month / 2 + 1)).toBe(true);
});

/** A sign-in whose token the app can swap, for `renewSignIn`. */
interface FakeSignIn {
  state: { token: string | undefined; adopted: string[] };
  host(deps: FetchDouble): RenewalHost;
}

function signIn(initial: string | undefined): FakeSignIn {
  const state: FakeSignIn["state"] = { token: initial, adopted: [] };
  return {
    state,
    host: (deps) => ({
      deps: { baseUrl: "https://relay.test", ...deps },
      token: () => state.token,
      adopt: (token) => {
        state.adopted.push(token);
        state.token = token;
      },
    }),
  };
}

test("renewing the sign-in hands the fresh token to the app and reports its lifetime", async () => {
  const fresh = tokenIssued(2_000_000, 2_003_600);
  const deps = answering(200, { token: fresh });
  const app = signIn("old");
  expect(await renewSignIn(app.host(deps))).toEqual({
    status: "renewed",
    issuedAt: 2_000_000_000,
    expiresAt: 2_003_600_000,
  });
  expect(app.state.adopted).toEqual([fresh]);
  // The request carried the token the sign-in held, not the fresh one.
  expect(deps.seen.map((s) => s.authorization)).toEqual(["Bearer old"]);
});

test("a refusal, a missing route, or no answer leaves the sign-in's token as it was", async () => {
  for (const status of [401, 404, 405, 500]) {
    const app = signIn("old");
    const outcome = await renewSignIn(app.host(answering(status)));
    expect(outcome.status).not.toBe("renewed");
    expect(app.state).toEqual({ token: "old", adopted: [] });
  }
  // The relay renewed to something that is no token: nothing to keep.
  const app = signIn("old");
  const bad = await renewSignIn(app.host(answering(200, { token: "junk" })));
  expect(bad).toEqual({ status: "unknown" });
  expect(app.state).toEqual({ token: "old", adopted: [] });
  // Signed out already: nothing is asked.
  const out = signIn(undefined);
  const deps = answering(200, { token: tokenIssued(1, 2) });
  expect(await renewSignIn(out.host(deps))).toEqual({ status: "unknown" });
  expect(deps.seen).toEqual([]);
});

test("an answer that arrives after the user signed out, or in again, is dropped: a fresh token never revives a sign-in that ended", async () => {
  const fresh = tokenIssued(2_000_000, 2_003_600);
  for (const meanwhile of [undefined, "another sign-in"]) {
    const app = signIn("old");
    const deps = answering(200, { token: fresh });
    // The user signs out (or in again) while the relay is answering.
    const slow = (async (input: string | URL | Request, init?: RequestInit) => {
      app.state.token = meanwhile;
      return deps.fetch(input, init);
    }) as typeof fetch;
    const outcome = await renewSignIn(app.host({ ...deps, fetch: slow }));
    expect(outcome).toEqual({ status: "unknown" });
    expect(app.state.adopted).toEqual([]);
    expect(app.state.token).toBe(meanwhile);
  }
});
