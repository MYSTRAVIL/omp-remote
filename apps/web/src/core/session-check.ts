import { z } from "zod";
import { sessionTokenLifetime } from "./auth";

/** What the relay says about a session token: accepted, refused, or no answer. */
export type SessionCheck = "valid" | "invalid" | "unknown";

/** Where and how to ask; production passes the page origin and `fetch`. */
export interface SessionCheckDeps {
  baseUrl: string;
  fetch: typeof fetch;
}

/**
 * Ask the relay whether it still accepts `token` (`GET /auth/session`). Only a
 * 401 is a refusal, and 200 or 204 an acceptance. Anything else gives no
 * answer and must not sign the device out: the network or the relay failed, or
 * the relay predates the route (405) or runs without sign-in (404).
 */
export async function checkSession(
  deps: SessionCheckDeps,
  token: string,
): Promise<SessionCheck> {
  let status: number;
  try {
    const res = await deps.fetch(`${deps.baseUrl}/auth/session`, {
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    status = res.status;
  } catch {
    return "unknown";
  }
  if (status === 401) return "invalid";
  return status === 200 || status === 204 ? "valid" : "unknown";
}

/**
 * What the relay answered a renewal request: a fresh token, or why none.
 * `invalid`: it refuses the sign-in (401: expired, or ended by a sign-out,
 * a revoked passkey, a changed password). `unsupported`: it predates renewal
 * (404, 405), so asking again is pointless. `unknown`: the network or the relay
 * failed, or the answer was unreadable; a later try may work.
 */
export type SessionRenewal =
  | { status: "renewed"; token: string }
  | { status: "invalid" | "unsupported" | "unknown" };

const RenewedBody = z.object({ token: z.string().min(1) });

/**
 * Trade `token` for a fresh one of the same sign-in
 * (`POST /auth/session/renew`, bearer). The old token stays good until it
 * expires, so a lost answer costs nothing: the next try renews again.
 */
export async function renewSession(
  deps: SessionCheckDeps,
  token: string,
): Promise<SessionRenewal> {
  let res: Response;
  try {
    res = await deps.fetch(`${deps.baseUrl}/auth/session/renew`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      cache: "no-store",
    });
  } catch {
    return { status: "unknown" };
  }
  if (res.status === 401) return { status: "invalid" };
  if (res.status === 404 || res.status === 405)
    return { status: "unsupported" };
  if (res.status !== 200) return { status: "unknown" };
  const body = RenewedBody.safeParse(await res.json().catch(() => undefined));
  return body.success
    ? { status: "renewed", token: body.data.token }
    : { status: "unknown" };
}

/**
 * Whether a sign-in is due for renewal: less than half of its lifetime, from
 * issue to expiry, remains. One already expired is past due; the relay
 * refuses it, and asking is how the app finds out.
 */
export function renewalDue(
  issuedAtMs: number,
  expiresAtMs: number,
  nowMs: number,
): boolean {
  return expiresAtMs - nowMs < (expiresAtMs - issuedAtMs) / 2;
}

/**
 * How renewing the sign-in came out, as `PhoneClient` takes it: the fresh
 * token's issue and expiry (epoch ms) once the app holds it, else why not.
 */
export type TokenRenewal =
  | { status: "renewed"; issuedAt: number; expiresAt: number }
  | { status: "invalid" | "unsupported" | "unknown" };

/** What renewing the sign-in needs from the app. */
export interface RenewalHost {
  deps: SessionCheckDeps;
  /** The sign-in's token now; undefined once it has ended. */
  token(): string | undefined;
  /** Keep `token` as the sign-in's from now on, wherever the old one was kept. */
  adopt(token: string): void;
}

/**
 * Renew the sign-in: ask the relay for a fresh token and hand it to the app.
 * An answer that comes back after the sign-in ended, or another began, is not
 * about this sign-in any more: it is dropped, and a fresh token never revives
 * what the user signed out of.
 */
export async function renewSignIn(host: RenewalHost): Promise<TokenRenewal> {
  const current = host.token();
  if (current === undefined) return { status: "unknown" };
  const answer = await renewSession(host.deps, current);
  if (host.token() !== current) return { status: "unknown" };
  if (answer.status !== "renewed") return answer;
  const lifetime = sessionTokenLifetime(answer.token);
  if (lifetime === undefined) return { status: "unknown" };
  host.adopt(answer.token);
  return {
    status: "renewed",
    issuedAt: lifetime.issuedAtMs,
    expiresAt: lifetime.expiresAtMs,
  };
}
