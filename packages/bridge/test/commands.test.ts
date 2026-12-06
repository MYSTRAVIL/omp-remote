import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expandPromptTemplate,
  loadPromptTemplates,
} from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { type OmpCommandHost, SessionCommands } from "../src/commands";

const root = await mkdtemp(join(tmpdir(), "omp-remote-commands-"));
afterAll(() => rm(root, { recursive: true, force: true }));

// A skill and a prompt template on disk, as omp finds them.
const skillDir = join(root, "skills", "demo");
const skillFile = join(skillDir, "SKILL.md");
await mkdir(skillDir, { recursive: true });
await writeFile(
  skillFile,
  "---\nname: demo\ndescription: Demo skill\n---\nRun scripts/check.sh, then report.\n",
);
const agentDir = join(root, "agent");
await mkdir(join(agentDir, "prompts"), { recursive: true });
await writeFile(
  join(agentDir, "prompts", "fix.md"),
  "---\ndescription: Fix an issue\n---\nFix issue $1 in $2. Context: $ARGUMENTS\n",
);
await writeFile(
  join(agentDir, "prompts", "explain.md"),
  "Explain this code simply.\n",
);

/** omp's own expansion and skill rendering, over this test's files: a
 *  markdown command `review-pr`, and `review`, which a TypeScript command of
 *  that name shadows at the desk. */
const host: OmpCommandHost = {
  discoverSlashCommands: async () => [
    {
      name: "review-pr",
      description: "Review a PR",
      content: "Review PR #$1, focusing on $@[2]",
      source: "via test",
    },
    { name: "review", description: "x", content: "x", source: "via test" },
  ],
  discoverPromptTemplates: () => loadPromptTemplates({ cwd: root, agentDir }),
  expandPromptTemplate,
  buildSkillPromptMessage,
};
/** What `pi.getCommands()` lists: a skill, the bundled TypeScript `review`
 *  and an extension command; neither of the last two can run from here. */
const listed = () => [
  {
    name: "skill:demo",
    description: "Demo skill",
    source: "skill" as const,
    path: skillFile,
  },
  { name: "review", source: "prompt" as const, path: "bundled:review" },
  { name: "ext", source: "extension" as const },
];

test("only commands the bridge can run are listed: skills, markdown commands and templates, none a desk command shadows", async () => {
  const commands = new SessionCommands(
    async () => host,
    () => {},
  );
  const listing = await commands.refresh(listed, root);
  // Templates come in directory order.
  expect(listing).toHaveLength(4);
  expect(listing).toEqual(
    expect.arrayContaining([
      { name: "skill:demo", source: "skill", description: "Demo skill" },
      { name: "review-pr", source: "prompt", description: "Review a PR" },
      { name: "fix", source: "prompt", description: "Fix an issue (user)" },
      {
        name: "explain",
        source: "prompt",
        description: "Explain this code simply. (user)",
      },
    ]),
  );
});

test("a skill expands as omp's /skill:<name> args: the whole skill without its frontmatter, its directory, and the user's args", async () => {
  const commands = new SessionCommands(
    async () => host,
    () => {},
  );
  await commands.refresh(listed, root);
  const result = await commands.expand(
    "skill:demo",
    "focus on auth",
    "/skill:demo focus on auth",
  );
  if (!result.ok || result.command.kind !== "skill")
    throw new Error("expected a skill");
  const { message, details } = result.command;
  expect(message).toStartWith(
    '[IMPORTANT: User invoked the "demo" skill; follow its instructions. Full skill below.]',
  );
  expect(message).toContain("Run scripts/check.sh, then report.");
  expect(message).not.toContain("description: Demo skill");
  expect(message).toContain(`[Skill directory: ${skillDir}]`);
  expect(message).toEndWith("User: focus on auth");
  expect(details).toMatchObject({
    name: "demo",
    path: skillFile,
    args: "focus on auth",
    prompt: "/skill:demo focus on auth",
  });
});

test("a prompt command expands as omp does: argument placeholders filled, frontmatter gone, args appended when the template has no placeholder", async () => {
  const commands = new SessionCommands(
    async () => host,
    () => {},
  );
  await commands.refresh(listed, root);
  expect(await commands.expand("fix", '42 "src/app.ts"', "")).toEqual({
    ok: true,
    command: {
      kind: "prompt",
      text: "Fix issue 42 in src/app.ts. Context: 42 src/app.ts",
    },
  });
  expect(await commands.expand("review-pr", "7 error handling", "")).toEqual({
    ok: true,
    command: {
      kind: "prompt",
      text: "Review PR #7, focusing on error handling",
    },
  });
  expect(await commands.expand("explain", "src/a.ts", "")).toEqual({
    ok: true,
    command: {
      kind: "prompt",
      text: "Explain this code simply.\n\nsrc/a.ts",
    },
  });
});

test("an unknown or unrunnable command is refused, never sent as text", async () => {
  const commands = new SessionCommands(
    async () => host,
    () => {},
  );
  await commands.refresh(listed, root);
  for (const name of ["nope", "review", "ext"])
    expect(await commands.expand(name, "", `/${name}`)).toEqual({
      ok: false,
      message: `This session has no command /${name}.`,
    });
});

test("without omp's exports no command is listed or run, and the failure is reported once", async () => {
  let reported = 0;
  const commands = new SessionCommands(
    () => Promise.reject(new Error("no host")),
    () => {
      reported += 1;
    },
  );
  expect(await commands.refresh(listed, root)).toEqual([]);
  expect(await commands.refresh(listed, root)).toEqual([]);
  expect((await commands.expand("skill:demo", "", "")).ok).toBe(false);
  expect(reported).toBe(1);
});
