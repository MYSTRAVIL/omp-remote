import type { InteractionPayload } from "@omp-remote/protocol";
import { z } from "zod";
import { DRAFT_MAX_AGE_MS, type DraftStorage } from "./composer-drafts";

export const ASK_DRAFTS_KEY = "omp-remote.ask.drafts";

/** How many questions' answers the device keeps, the last edited first. */
export const ASK_DRAFTS_MAX = 20;

/**
 * How long answers outlive a question a complete replay no longer carries. A
 * restarted host-agent replays before its bridges are back, and a bridge
 * asks its waiting questions again when it reconnects: the answers must still
 * be there then.
 */
export const ASK_GONE_MS = 10 * 60 * 1000;

/** One question's answer as it was left: the picked options' indexes, as
 *  the groups hold them, and the text of its own. */
const AskAnswer = z.object({ picks: z.array(z.string()), text: z.string() });
export type AskAnswer = z.infer<typeof AskAnswer>;

/** The answers of one request as they were left. */
const AskAnswers = z.object({
  /** The question shown, when they show one at a time. */
  step: z.number().int().nonnegative(),
  /** By field of the form, or by question. */
  answers: z.array(AskAnswer),
  /** By yes/no card of the form: its verdict. */
  cards: z.array(z.enum(["yes", "no", "skip"])),
});
export type AskAnswers = z.infer<typeof AskAnswers>;

const StoredAsk = AskAnswers.extend({
  sessionId: z.string(),
  id: z.string(),
  /** What was asked (`askShape`): omp numbers its requests afresh in each
   *  process, so another question can come under the same id. */
  shape: z.string(),
  /** Where the session ran, once known: that machine's replay says whether
   *  the question still waits. */
  machineId: z.string().optional(),
  at: z.number(),
  /** When a complete replay first came without the question. */
  goneAt: z.number().optional(),
});
type StoredAsk = z.infer<typeof StoredAsk>;

/** The request an answer belongs to. */
export interface AskKey {
  readonly sessionId: string;
  readonly id: string;
}

/** What a request asks, short enough to keep: the same questions with the
 *  same options read the same. */
function askShape(payload: InteractionPayload): string {
  const asked =
    payload.kind === "ask"
      ? payload.questions.map((question) => [
          question.question,
          question.options?.map((option) => option.label) ?? [],
        ])
      : payload.kind;
  let hash = 0;
  for (const char of JSON.stringify(asked))
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) | 0;
  return hash.toString(36);
}

/**
 * The answers half-filled into waiting questions, kept in one `localStorage`
 * key until the question is answered or gone, so a reload, or Android killing
 * a backgrounded PWA, does not empty a form. Kept as `ComposerDrafts` keeps a
 * session's text: every call reads storage again, an entry that does not
 * parse is dropped on its own, and storage that is denied or full only loses
 * what it would have kept. A machine out of reach never costs an answer: only
 * its own frames say a question is over.
 */
export class AskDrafts {
  readonly #storage: DraftStorage;
  readonly #now: () => number;

  constructor(storage: DraftStorage, now: () => number = Date.now) {
    this.#storage = storage;
    this.#now = now;
  }

  /** The answers left for the request, or undefined when there are none. */
  get(key: AskKey, payload: InteractionPayload): AskAnswers | undefined {
    const kept = this.#load().find((ask) => sameAsk(ask, key));
    return kept?.shape === askShape(payload) ? kept : undefined;
  }

  /** Keep the request's answers as they are now; false when storage refused. */
  set(
    key: AskKey,
    payload: InteractionPayload,
    answers: AskAnswers,
    machineId?: string,
  ): boolean {
    const others = this.#load().filter((ask) => !sameAsk(ask, key));
    return this.#write([
      {
        sessionId: key.sessionId,
        id: key.id,
        shape: askShape(payload),
        ...(machineId === undefined ? {} : { machineId }),
        at: this.#now(),
        ...answers,
      },
      ...others.slice(0, ASK_DRAFTS_MAX - 1),
    ]);
  }

  /** The request was answered, skipped or settled elsewhere. */
  remove(key: AskKey): void {
    this.#keep((ask) => !sameAsk(ask, key));
  }

  /** The session ended: nothing it asked waits any more. */
  removeSession(sessionId: string): void {
    this.#keep((ask) => ask.sessionId !== sessionId);
  }

  /**
   * `machineId`'s replay is complete: `asked` says whether a request still
   * waits. One that does not goes {@link ASK_GONE_MS} from now, unless it is
   * asked again by then.
   */
  settle(machineId: string, asked: (key: AskKey) => boolean): void {
    let changed = false;
    const asks = this.#load().map((ask): StoredAsk => {
      if (ask.machineId !== machineId) return ask;
      const { goneAt, ...waits } = ask;
      if (asked(ask) === (goneAt === undefined)) return ask;
      changed = true;
      return goneAt === undefined ? { ...ask, goneAt: this.#now() } : waits;
    });
    if (changed) this.#write(asks);
  }

  #keep(keep: (ask: StoredAsk) => boolean): void {
    const asks = this.#load();
    const kept = asks.filter(keep);
    if (kept.length !== asks.length) this.#write(kept);
  }

  /** What is stored and still good, the last edited first. */
  #load(): StoredAsk[] {
    let json: unknown;
    try {
      const raw = this.#storage.getItem(ASK_DRAFTS_KEY);
      if (raw === null) return [];
      json = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(json)) return [];
    const now = this.#now();
    return json.flatMap((item: unknown) => {
      const ask = StoredAsk.safeParse(item);
      return ask.success &&
        now - ask.data.at <= DRAFT_MAX_AGE_MS &&
        (ask.data.goneAt === undefined || now - ask.data.goneAt <= ASK_GONE_MS)
        ? [ask.data]
        : [];
    });
  }

  #write(asks: StoredAsk[]): boolean {
    try {
      if (asks.length === 0) this.#storage.removeItem(ASK_DRAFTS_KEY);
      else this.#storage.setItem(ASK_DRAFTS_KEY, JSON.stringify(asks));
      return true;
    } catch {
      // Quota or denied storage: the answers stay in the form.
      return false;
    }
  }
}

function sameAsk(ask: AskKey, key: AskKey): boolean {
  return ask.id === key.id && ask.sessionId === key.sessionId;
}
