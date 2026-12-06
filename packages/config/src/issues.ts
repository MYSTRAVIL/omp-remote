import type { z } from "zod";
import { KNOWN_KEYS } from "./schema";

/** Edit distance between `a` and `b`, ignoring case. */
function distance(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++)
      row.push(
        Math.min(
          (prev[j] ?? 0) + 1,
          (row[j - 1] ?? 0) + 1,
          (prev[j - 1] ?? 0) + (x[i - 1] === y[j - 1] ? 0 : 1),
        ),
      );
    prev = row;
  }
  return prev[y.length] ?? 0;
}

/** The valid key nearest to `key`, or undefined when none is a plausible typo. */
export function closestKey(
  key: string,
  valid: readonly string[],
): string | undefined {
  let best: { key: string; d: number } | undefined;
  for (const candidate of valid) {
    const d = distance(key, candidate);
    if (best === undefined || d < best.d) best = { key: candidate, d };
  }
  // A transposition costs two edits; allow a third of the name, never all of it.
  const limit = Math.min(
    Math.max(2, Math.ceil(key.length / 3)),
    key.length - 1,
  );
  return best !== undefined && best.d <= limit ? best.key : undefined;
}

function at(path: readonly PropertyKey[]): string {
  return path.map(String).join(".");
}

/**
 * One line per problem in a `config.json` that failed the schema. An unknown
 * key names itself, where it sits and the closest valid key (a typo in a
 * name would otherwise fall back to a default without a word).
 */
export function describeConfigIssues(error: z.ZodError): string {
  const lines: string[] = [];
  for (const issue of error.issues) {
    if (issue.code === "unrecognized_keys") {
      const where = at(issue.path);
      const valid = KNOWN_KEYS[where];
      for (const key of issue.keys) {
        const here = where === "" ? key : `${where}.${key}`;
        const guess = valid === undefined ? undefined : closestKey(key, valid);
        lines.push(
          guess === undefined
            ? `${here}: unknown key${valid === undefined ? "" : ` (valid keys: ${valid.join(", ")})`}`
            : `${here}: unknown key, did you mean "${guess}"?`,
        );
      }
    } else lines.push(`${at(issue.path) || "(root)"}: ${issue.message}`);
  }
  return lines.join("; ");
}
