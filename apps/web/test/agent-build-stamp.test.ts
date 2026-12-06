import { expect, test } from "bun:test";
import { join } from "node:path";
import { checkoutAgentBuild } from "../../../packages/agent/src/build";
import { resolveAgentBuildId } from "../vite.config";

// Settings > About compares `__OMP_AGENT_BUILD__` with the build each
// host-agent reports, so both must come from the same formula.
test("the web build stamps the same agent build the host-agent reports", async () => {
  const repo = join(import.meta.dir, "..", "..", "..");
  const agent = await checkoutAgentBuild(repo);
  expect(resolveAgentBuildId()).toBe(agent ?? "");
});
