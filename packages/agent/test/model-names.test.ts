import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDiagnostic } from "../src/diagnostics";
import { MODEL_NAMES_MAX, ModelNames } from "../src/model-names";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** Where a test's names file goes, in a state dir not created yet. */
function namesPath(): string {
  const root = mkdtempSync(join(tmpdir(), "omp-remote-names-"));
  roots.push(root);
  return join(root, "state", "model-names.json");
}

test("a restarted host-agent knows the model names its last run heard, a renamed model by its new name, and the latest ones past the cap", async () => {
  const path = namesPath();
  const before = new ModelNames({ path });
  // No file yet: nothing is known, nothing is reported.
  await before.load();
  expect(before.nameOf("litellm-local/qwen")).toBeUndefined();
  await before.learn([
    ["litellm-local/qwen", "Qwen"],
    // Half a pair names nothing.
    ["p/unnamed", undefined],
    [undefined, "No id"],
  ]);
  await before.learn([["litellm-local/qwen", "Qwen3.8 27B"]]);

  const after = new ModelNames({ path });
  await after.load();
  expect(after.nameOf("litellm-local/qwen")).toBe("Qwen3.8 27B");
  expect(after.nameOf("p/unnamed")).toBeUndefined();

  // Past the cap the name heard first goes, also from the file.
  await after.learn(
    Array.from(
      { length: MODEL_NAMES_MAX },
      (_, i) => [`p/m${i}`, `M${i}`] as const,
    ),
  );
  expect(after.nameOf("litellm-local/qwen")).toBeUndefined();
  const again = new ModelNames({ path });
  await again.load();
  expect(again.nameOf("litellm-local/qwen")).toBeUndefined();
  expect(again.nameOf(`p/m${MODEL_NAMES_MAX - 1}`)).toBe(
    `M${MODEL_NAMES_MAX - 1}`,
  );
});

test("a names file that cannot be read starts empty and is reported, and the names heard then replace it", async () => {
  const path = namesPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{ not json");
  const diagnostics: AgentDiagnostic[] = [];
  const names = new ModelNames({
    path,
    diagnostic: (event) => diagnostics.push(event),
  });
  await names.load();
  expect(diagnostics).toEqual([
    { event: "model_names_failed", code: "load-failed" },
  ]);
  await names.learn([["a/b", "B"]]);
  const after = new ModelNames({ path });
  await after.load();
  expect(after.nameOf("a/b")).toBe("B");
});
