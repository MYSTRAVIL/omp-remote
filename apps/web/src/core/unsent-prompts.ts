import { z } from "zod";
import { DRAFT_MAX_AGE_MS, type DraftStorage } from "./composer-drafts";

export const UNSENT_PROMPTS_KEY = "omp-remote.prompts.unsent";

/** How many messages the device keeps, the newest first. */
export const UNSENT_PROMPTS_MAX = 50;

/** A message this phone sent that its host has not said omp took in. */
const UnsentPrompt = z.object({
  /** The id it was sent under, which a resend sends again: the host then
   *  holds back a message omp already has. */
  clientId: z.string().min(1),
  machineId: z.string().min(1),
  sessionId: z.string().min(1),
  text: z.string(),
  mode: z.enum(["steer", "followUp", "aside"]),
  /** The session command it ran, if it ran one. */
  command: z.object({ name: z.string(), args: z.string() }).optional(),
  /** It went with photos or files. They are not kept, so a resend from
   *  another page load goes without them. */
  attachments: z.boolean(),
  /** When it was sent, on this phone's clock. */
  at: z.number(),
});
export type UnsentPrompt = z.infer<typeof UnsentPrompt>;

/**
 * The messages sent from this device that are not known to have reached omp,
 * kept in one `localStorage` key from the send until the host names them on
 * omp's own message, so closing the app, or Android killing it, never loses
 * one unsaid. The next load shows them in their session as not delivered
 * (`AppStore.setUnsentPrompts`); nothing sends one but the user's Resend.
 * Kept as `ComposerDrafts` keeps a session's text: every call reads storage
 * again, so two tabs keep each other's; a message older than a draft may be
 * goes, an entry that does not parse is dropped on its own, and denied or
 * full storage keeps nothing.
 */
export class UnsentPrompts {
  readonly #storage: DraftStorage;
  readonly #now: () => number;

  constructor(storage: DraftStorage, now: () => number = Date.now) {
    this.#storage = storage;
    this.#now = now;
  }

  /** The messages kept, the newest first. */
  list(): UnsentPrompt[] {
    let json: unknown;
    try {
      const raw = this.#storage.getItem(UNSENT_PROMPTS_KEY);
      if (raw === null) return [];
      json = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(json)) return [];
    const oldest = this.#now() - DRAFT_MAX_AGE_MS;
    return json.flatMap((item: unknown) => {
      const prompt = UnsentPrompt.safeParse(item);
      return prompt.success && prompt.data.at >= oldest ? [prompt.data] : [];
    });
  }

  /** Keep a message as it is sent, or sent again; false when storage
   *  refused, so it lives only in the page. */
  put(prompt: Omit<UnsentPrompt, "at">): boolean {
    const others = this.list().filter(
      (kept) => kept.clientId !== prompt.clientId,
    );
    return this.#write([
      { ...prompt, at: this.#now() },
      ...others.slice(0, UNSENT_PROMPTS_MAX - 1),
    ]);
  }

  /** omp has the message: nothing to keep. */
  remove(clientId: string): void {
    this.#keep((prompt) => prompt.clientId !== clientId);
  }

  /** The machine is no longer paired here: nothing of it stays. */
  forgetMachine(machineId: string): void {
    this.#keep((prompt) => prompt.machineId !== machineId);
  }

  /** omp moved session `from` to the id `to`, its messages with it. */
  move(from: string, to: string): void {
    const kept = this.list();
    if (!kept.some((prompt) => prompt.sessionId === from)) return;
    this.#write(
      kept.map((prompt) =>
        prompt.sessionId === from ? { ...prompt, sessionId: to } : prompt,
      ),
    );
  }

  #keep(keep: (prompt: UnsentPrompt) => boolean): void {
    const prompts = this.list();
    const kept = prompts.filter(keep);
    if (kept.length !== prompts.length) this.#write(kept);
  }

  #write(prompts: UnsentPrompt[]): boolean {
    try {
      if (prompts.length === 0) this.#storage.removeItem(UNSENT_PROMPTS_KEY);
      else this.#storage.setItem(UNSENT_PROMPTS_KEY, JSON.stringify(prompts));
      return true;
    } catch {
      return false;
    }
  }
}
