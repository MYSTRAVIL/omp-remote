import { expect, test } from "bun:test";
import { EMBED_GUIDE, withEmbedGuide } from "../src/embed-guide";
import type { SessionOrigin } from "../src/subagent";

const origin = (kind: "main" | "sub", hasUI = true): SessionOrigin => ({
  agent: { kind },
  hasUI,
  sessionManager: { getSessionFile: () => undefined, getHeader: () => null },
});
const SPAWNED = { OMP_REMOTE_SPAWN_ID: "n1" };

test("only the main session of an omp the phone started hears of embeds, and once", () => {
  const main = origin("main");
  expect(withEmbedGuide(["omp"], main, SPAWNED)).toEqual(["omp", EMBED_GUIDE]);
  expect(withEmbedGuide(["omp", EMBED_GUIDE], main, SPAWNED)).toBeUndefined();
  expect(withEmbedGuide(["omp"], main, {})).toBeUndefined();
  expect(withEmbedGuide(["omp"], origin("sub"), SPAWNED)).toBeUndefined();
  // An `omp -p` that the session's own tools started inherits the variable.
  expect(
    withEmbedGuide(["omp"], origin("main", false), SPAWNED),
  ).toBeUndefined();
  // omp-manager's tab has its own hook for this.
  expect(
    withEmbedGuide(["omp"], main, { ...SPAWNED, OMP_MANAGER_EMBEDS: "1" }),
  ).toBeUndefined();
});
