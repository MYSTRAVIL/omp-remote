import { SpawnTarget } from "@omp-remote/protocol";
import { z } from "zod";

export const MachineId = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);

const listenDefaults = { host: "0.0.0.0", port: 8788 };
const listenShape = z.strictObject({
  host: z.string().optional(),
  port: z.number().int().min(0).max(65535).optional(),
});
const listen = listenShape.transform((v) => ({
  host: listenDefaults.host,
  port: listenDefaults.port,
  ...v,
}));

const serverShape = z.strictObject({
  listen: listen.optional(),
  publicUrl: z
    .url()
    .refine((u) => u.startsWith("https://"), {
      message:
        "must be an https:// URL, the address your reverse proxy serves (leave it out when the phone connects over plain HTTP)",
    })
    .optional(),
  webRoot: z.string().optional(),
  sessionTtlSec: z.number().int().positive().optional(),
  rememberTtlSec: z.number().int().positive().optional(),
  collabRelay: z.boolean().optional(),
  pushSubject: z.string().optional(),
  /**
   * A loopback peer is a reverse proxy that sets `X-Real-IP` to its client
   * (nginx; Caddy with `header_up X-Real-IP {remote_host}`), which the
   * per-client limits then key on. Off by default: headers are ignored.
   */
  trustProxy: z.boolean().optional(),
});

export const ServerSection = serverShape.transform((v) => ({
  listen: v.listen ?? {
    host: listenDefaults.host,
    port: listenDefaults.port,
  },
  publicUrl: v.publicUrl,
  webRoot: v.webRoot,
  sessionTtlSec: v.sessionTtlSec ?? 3600,
  rememberTtlSec: v.rememberTtlSec ?? 2_592_000,
  collabRelay: v.collabRelay ?? false,
  pushSubject: v.pushSubject ?? "mailto:omp-remote@localhost",
  trustProxy: v.trustProxy ?? false,
}));

const agentDefaults: { collab: boolean; ompBin: string; spawnIn: SpawnTarget } =
  { collab: false, ompBin: "omp", spawnIn: "terminal" };
const devClientShape = z.strictObject({
  port: z.number().int().optional(),
  origins: z.array(z.string()).optional(),
});
const agentShape = z.strictObject({
  serverUrl: z.url(),
  /**
   * Deprecated: the one phone an agent served before it served every paired
   * device. An agent that finds it prunes `pairing.json` to that device once,
   * then removes it from this file. Nothing writes it any more.
   */
  phoneId: z.string().optional(),
  collab: z.boolean().optional(),
  /** The loopback port the agent's Collab relay listens on when `collab` is
   *  on; omp's `collab.relayUrl` points at it. */
  collabRelayPort: z.number().int().min(1).max(65535).optional(),
  ompBin: z.string().optional(),
  /** Where a phone spawn opens omp when the phone does not choose: the OS
   *  terminal, or VS Code through the omp-manager extension. */
  spawnIn: SpawnTarget.optional(),
  /** Regular expressions: a stored omp session whose first prompt (on one
   *  line, at most 120 characters) one matches is left out of the phone's
   *  past sessions. One that is not a regular expression is skipped, never
   *  an error. */
  hidePrompts: z.array(z.string()).optional(),
  devClient: devClientShape.optional(),
});

export const AgentSection = agentShape.transform((v) => ({
  serverUrl: v.serverUrl,
  phoneId: v.phoneId,
  collab: v.collab ?? agentDefaults.collab,
  collabRelayPort: v.collabRelayPort ?? 4317,
  ompBin: v.ompBin ?? agentDefaults.ompBin,
  spawnIn: v.spawnIn ?? agentDefaults.spawnIn,
  hidePrompts: v.hidePrompts ?? [],
  devClient: v.devClient
    ? {
        port: v.devClient.port ?? 4319,
        origins: v.devClient.origins ?? ["http://localhost:4318"],
      }
    : undefined,
}));

const configShape = z.strictObject({
  version: z.literal(1),
  machineId: MachineId,
  server: ServerSection.optional(),
  agent: AgentSection.optional(),
});

export const Config = configShape.refine(
  (c) => c.server || c.agent,
  "config needs a server or an agent section",
);
export type Config = z.infer<typeof Config>;

/**
 * The keys each object in `config.json` accepts, by dotted path (`""` is the
 * file's top level). Only used to say which key a typo was meant to be.
 */
export const KNOWN_KEYS: Record<string, readonly string[]> = {
  "": Object.keys(configShape.shape),
  server: Object.keys(serverShape.shape),
  "server.listen": Object.keys(listenShape.shape),
  agent: Object.keys(agentShape.shape),
  "agent.devClient": Object.keys(devClientShape.shape),
};
