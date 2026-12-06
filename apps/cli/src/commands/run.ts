import { parseArgs } from "node:util";
import { type RunningAgent, startAgent } from "@omp-remote/agent/src/main";
import {
  PairingIncompleteError,
  type PairingResult,
} from "@omp-remote/agent/src/pair";
import {
  type RunningServer,
  startServer,
} from "@omp-remote/aggregator/src/main";
import { loadConfig } from "@omp-remote/config";
import type { CliDeps } from "../deps";
import { labelledPhoneUrl, phoneUrls } from "../urls";
import { ensureWebApp } from "../web-app";
import {
  type PairTarget,
  agentServerUrl,
  needsPairing,
  pairPhone,
  pairingPhoneUrl,
} from "./pair";

/**
 * Pair a phone for `run`, with a fresh code each time one ends unpaired (it
 * expired, the phone cancelled, or its app was too old): the server keeps
 * serving meanwhile, so a missed code never ends the process. `undefined`
 * when a stop is requested first.
 */
async function pairWhileRunning(
  target: PairTarget,
  deps: CliDeps,
  stopRequested: Promise<void>,
): Promise<PairingResult | undefined> {
  const stopped = stopRequested.then(() => undefined);
  for (;;) {
    try {
      return await Promise.race([pairPhone(target, deps), stopped]);
    } catch (err) {
      if (
        !(err instanceof Error && err.cause instanceof PairingIncompleteError)
      )
        throw err;
      deps.print(`${err.cause.message} Here is a fresh pairing code.`);
    }
  }
}

/**
 * `omp-remote run`: run this machine's server and/or agent in the foreground
 * until SIGINT/SIGTERM. The agent of a machine that also runs the server dials
 * it over loopback. An agent with no machine token or no paired phone pairs
 * one first, showing a fresh code whenever one expires.
 */
export async function run(args: string[], deps: CliDeps): Promise<number> {
  parseArgs({ args, options: {}, strict: true, allowPositionals: false });
  const loaded = await loadConfig();
  const stopRequested = deps.stopRequested();
  let server: RunningServer | undefined;
  let agent: RunningAgent | undefined;
  const stop = async (): Promise<void> => {
    await agent?.stop();
    await server?.stop();
  };
  try {
    if (loaded.server !== undefined) {
      await ensureWebApp({ webRoot: loaded.server.webRoot, print: deps.print });
      server = await startServer(loaded);
      deps.print(
        `omp-remote server on port ${server.port}. Open it on your phone:`,
      );
      for (const url of phoneUrls(
        loaded.server,
        server.port,
        deps.networkInterfaces(),
        await deps.defaultRouteAddress(),
      ))
        deps.print(`  ${labelledPhoneUrl(url)}`);
      if (process.platform === "win32")
        deps.print(
          "If the phone cannot open this, allow Bun through Windows Defender Firewall (Private networks) and try again.",
        );
    }
    if (loaded.agent !== undefined) {
      const cfg = { ...loaded, agent: loaded.agent };
      const serverUrl = agentServerUrl(cfg, server?.port);
      if (await needsPairing()) {
        const paired = await pairWhileRunning(
          {
            machineId: cfg.machineId,
            serverUrl,
            phoneUrl: await pairingPhoneUrl(cfg, deps, server?.port),
            renew: true,
          },
          deps,
          stopRequested,
        );
        if (paired === undefined) {
          await stop();
          return 0;
        }
      }
      agent = await startAgent({ ...cfg, agent: { ...cfg.agent, serverUrl } });
      deps.print(`Agent ${cfg.machineId} is connecting to ${serverUrl}.`);
    }
  } catch (err) {
    await stop();
    throw err;
  }
  deps.print("omp-remote is running; Ctrl+C stops it.");
  await stopRequested;
  await stop();
  return 0;
}
