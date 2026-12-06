/**
 * The repo paths whose code a host-agent runs. The agent's build is the last
 * commit that touched one of them (`git log -1 --format=%h -- <paths>`), so a
 * docs-only or web-only commit leaves it as it was. The web app stamps the same
 * build at its own build time (`__OMP_AGENT_BUILD__`, apps/web/vite.config.ts),
 * and Settings > About compares the two. Kept free of imports: vite.config.ts
 * loads it.
 */
export const AGENT_BUILD_PATHS = [
  "packages",
  "apps/cli",
  "apps/aggregator",
  "package.json",
  "bun.lock",
] as const;
