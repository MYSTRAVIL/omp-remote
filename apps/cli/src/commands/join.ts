import { parseArgs } from "node:util";
import { Config, configPath, loadConfig, saveConfig } from "@omp-remote/config";
import type { CliDeps } from "../deps";
import { httpBaseUrl } from "../urls";
import {
  defaultMachineName,
  parseMachineName,
  refuseExistingConfig,
} from "./init";
import { pairPhone } from "./pair";

/**
 * `--force` replaces the config with an agent-only one, which would drop this
 * machine's server (and the agent would then dial the other server instead of
 * its own). Recovering a machine the server revoked is `omp-remote pair`.
 */
async function refuseDroppingServer(): Promise<void> {
  let existing: Config;
  try {
    existing = await loadConfig();
  } catch {
    return; // missing or broken: nothing to lose.
  }
  if (existing.server !== undefined)
    throw new Error(
      `${configPath()} sets up a server on this machine, and join would remove it. To pair another device or recover a revoked machine run \`omp-remote pair\`; to make this machine an agent of another server only, delete ${configPath()} first`,
    );
}

/**
 * `omp-remote join <url>`: make this machine an agent of the server at `url`
 * and pair a device with it. The config is written once the pairing is done,
 * so a failed join leaves none behind and can simply run again.
 */
export async function join(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      force: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  const [serverUrl, ...extra] = positionals;
  if (serverUrl === undefined || extra.length > 0)
    throw new Error(
      "usage: omp-remote join <server-url> [--name <name>] [--force]",
    );
  const baseUrl = httpBaseUrl(serverUrl);
  const flagName =
    values.name === undefined ? undefined : parseMachineName(values.name);
  await refuseExistingConfig(values.force);
  await refuseDroppingServer();
  const machineId =
    flagName ??
    parseMachineName(
      await deps.ask("Machine name", defaultMachineName(deps.hostname())),
    );

  await pairPhone(
    { machineId, serverUrl, phoneUrl: baseUrl, renew: false },
    deps,
  );
  await saveConfig(
    Config.parse({ version: 1, machineId, agent: { serverUrl } }),
  );
  deps.print(`Joined ${baseUrl} as ${machineId}; wrote ${configPath()}.`);
  deps.print(
    "Next: `omp-remote install` starts the agent now and at every login (`omp-remote run` tries it in the foreground).",
  );
  return 0;
}
