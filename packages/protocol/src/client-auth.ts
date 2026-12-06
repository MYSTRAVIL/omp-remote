/**
 * The subprotocol a phone negotiates on the aggregator's `/client` socket. A
 * browser cannot set WebSocket headers, so the phone offers this protocol plus
 * `omp-remote.<session token>`. The aggregator checks the token before it
 * upgrades and selects only this protocol, never the token entry. The token
 * stays out of the URL, which proxies and access logs keep.
 */
export const CLIENT_PROTOCOL = "omp-remote";
const CLIENT_TOKEN_PREFIX = `${CLIENT_PROTOCOL}.`;

/**
 * An HTTP `token` (RFC 7230 §3.2.6): what a subprotocol may hold. A browser
 * throws on any other offer.
 */
const PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * The subprotocols a phone offers to open `/client` with session `token`. A
 * token the relay issued is base64url `.` base64url, all protocol characters,
 * so it rides as is. Any other string is no token the relay would accept: it
 * is left out, and the relay refuses the dial as it refuses any bad token.
 */
export function clientProtocols(token: string): string[] {
  return PROTOCOL_TOKEN.test(token)
    ? [CLIENT_PROTOCOL, `${CLIENT_TOKEN_PREFIX}${token}`]
    : [CLIENT_PROTOCOL];
}

/** The subprotocols a `Sec-WebSocket-Protocol` request header offers, in order. */
export function offeredProtocols(header: string | null): string[] {
  if (header === null) return [];
  return header
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol !== "");
}

/**
 * The session token among the `offered` subprotocols, or `undefined` unless
 * they offer both the client protocol and a token.
 */
export function clientTokenOffered(
  offered: readonly string[],
): string | undefined {
  if (!offered.includes(CLIENT_PROTOCOL)) return undefined;
  return offered
    .find((protocol) => protocol.startsWith(CLIENT_TOKEN_PREFIX))
    ?.slice(CLIENT_TOKEN_PREFIX.length);
}
