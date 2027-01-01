import { type SessionOrigin, isSubagentSession } from "./subagent";

/**
 * What a session started from omp-remote is told about embeds: its reader sits
 * at the app, and omp itself speaks only of `<img>` and HTML pages. The syntax
 * is `parseLocalEmbed` (protocol `embeds.ts`), the notes' form `embed-notes.ts`
 * of the web app. omp-manager tells its own tabs the same.
 */
export const EMBED_GUIDE = `# Embeds in this chat
The user reads this chat in the omp-remote app, on a phone or in a browser. There an \`<iframe src="…" title="…"></iframe>\` alone on its line also shows local files. The path is relative to the working directory, with spaces as they are. All of these need \`<iframe>\`; \`<img>\` shows only a plain picture:
- Video and audio play: \`<iframe src="out/my clip.mp4" title="…"></iframe>\`, or \`voice.mp3\`. \`#t=83\` or \`#t=1:23\` after the name opens at that moment, \`#t=83,95\` plays only that part. Pointing out moments in a video? One embed per moment.
- Two pictures or two videos under a slider: \`<iframe src="before.png?vs=after.png" title="…"></iframe>\`.
- Pictures to choose from or to go through: \`<iframe src="looks/*.webp" title="…"></iframe>\`, or \`src="a.png?set=b.png|c.png"\`. They show one at a time with a row of small ones; each picture the user picked arrives in his message as a line \`Pick: looks/b.webp\`. One picture works too, and \`<img>\` is enough when there is nothing to choose or comment.
- The user can write notes on all of these. They arrive in his message as \`out/clip.mp4 at 1:06.20 (frame 1986), spot 640,360 in 1280x720: text\`; spots and areas are pixels of that file.
- HTML files run their scripts. They have no storage and cannot fetch other local files: put the data into the page.
- An \`<iframe>\` works only at the top level of a reply, not inside a list, a table or a \`:::\` block. Pictures (\`<img>\`) show there too.
Embed a file the user should see or hear now; otherwise name its path.`;

/**
 * The system prompt with {@link EMBED_GUIDE}, for the main session of an omp
 * that omp-remote started; undefined leaves the prompt as it is. omp-manager's
 * tabs get the text from its own hook, and no session needs it twice.
 */
export function withEmbedGuide(
  systemPrompt: readonly string[],
  ctx: SessionOrigin,
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  // Without a UI it is an omp that the session's own tools started.
  return env.OMP_REMOTE_SPAWN_ID &&
    env.OMP_MANAGER_EMBEDS !== "1" &&
    ctx.hasUI &&
    !isSubagentSession(ctx) &&
    !systemPrompt.includes(EMBED_GUIDE)
    ? [...systemPrompt, EMBED_GUIDE]
    : undefined;
}
