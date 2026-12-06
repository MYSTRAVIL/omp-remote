import { clientProtocols } from "@omp-remote/protocol";

/** Where and how the phone dials the relay's `/client` socket. */
export interface RelayDial {
  url: string;
  /** The WebSocket subprotocols to offer; they carry the session token. */
  protocols: string[];
}

/**
 * The `/client` dial for a page served by the relay at `origin`, signed in with
 * `token`. The token rides as a subprotocol, never in the URL, which proxies
 * and access logs keep.
 */
export function relayDial(origin: string, token: string): RelayDial {
  return {
    url: `${origin.replace(/^http/, "ws")}/client`,
    protocols: clientProtocols(token),
  };
}
