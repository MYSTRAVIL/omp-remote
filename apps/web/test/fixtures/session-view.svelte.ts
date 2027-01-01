/// <reference lib="dom" />
import type { InteractionFrame, SessionMeta } from "@omp-remote/protocol";
import { flushSync, mount, unmount } from "svelte";
import { AskDrafts } from "../../src/core/ask-drafts";
import type { ChatPreferences } from "../../src/core/chat-preferences";
import type { ComposerDrafts } from "../../src/core/composer-drafts";
import type { ComposerPreferences } from "../../src/core/composer-preferences";
import { EmbedNotes } from "../../src/core/embed-notes";
import type { RecentPrompts } from "../../src/core/recent-prompts";
import type { SessionPref } from "../../src/core/session-prefs";
import type { SessionCatalog } from "../../src/core/store";
import type { TranscriptState } from "../../src/core/transcript";
import SessionViewComponent from "../../src/ui/conversation/SessionView.svelte";
import type {
  SessionViewControls,
  SessionViewProps,
} from "../../src/ui/conversation/session-view";
import type { ControlHandlers } from "../../src/ui/handlers";

/** `handlers` with a clock that runs what it schedules at once (a test's
 *  own `schedule` wins), so the search's typing pause never waits on time. */
function clocked(handlers: ControlHandlers): ControlHandlers {
  return {
    schedule: (fn) => {
      fn();
      return () => {};
    },
    ...handlers,
  };
}

/** The view's props as raw state: the store's transcript is changed in
 *  place, so it must never be copied into a proxy. */
function rawProps(initial: SessionViewProps): SessionViewProps {
  let data = $state.raw(initial.data);
  let shown = $state(initial.shown);
  let handlers = $state.raw(clocked(initial.handlers));
  let connection = $state.raw(initial.connection);
  return {
    ...initial,
    get data() {
      return data;
    },
    set data(next) {
      data = next;
    },
    get shown() {
      return shown;
    },
    set shown(next) {
      shown = next;
    },
    get handlers() {
      return handlers;
    },
    set handlers(next) {
      handlers = clocked(next);
    },
    get connection() {
      return connection;
    },
    set connection(next) {
      connection = next;
    },
  };
}

/** The views not disposed of yet. */
const live = new Set<SessionView>();

/** Unmount every view still mounted: one that outlives its test keeps what it
 *  subscribed to on a document that is gone. */
export function disposeViews(): void {
  for (const view of live) view.dispose();
}

/**
 * Test driver: `SessionView.svelte` on its own, driven the way the workspace
 * drives it. `update` hands it the session as a store change would, and
 * flushes; `node` is its `section`, which a test places in the document, or
 * `root` (the section and what the view draws beside it: a subagent's view).
 */
export class SessionView {
  readonly node: HTMLElement;
  readonly root: HTMLElement;
  readonly #props: SessionViewProps;
  readonly #instance: SessionViewControls;
  readonly #unsubscribeChat: () => void;

  constructor(
    session: SessionMeta,
    handlers: ControlHandlers,
    preferences: ComposerPreferences,
    chat: ChatPreferences,
    drafts: ComposerDrafts,
    recent: RecentPrompts,
  ) {
    const target = document.createElement("div");
    this.#props = rawProps({
      sessionId: session.id,
      data: undefined,
      shown: false,
      handlers,
      connection: handlers.connectionStatus?.(),
      preferences,
      chat,
      drafts,
      asks: new AskDrafts(localStorage),
      notes: new EmbedNotes(localStorage),
      recent,
    });
    // tsc types .svelte imports through svelte.d.ts, which knows no exports.
    this.#instance = mount(SessionViewComponent, {
      target,
      props: this.#props,
    }) as unknown as SessionViewControls;
    // Effects (the feed's listeners, its ResizeObserver) start now.
    flushSync();
    const node = target.querySelector<HTMLElement>("section.session-view");
    if (!node) throw new Error("no session view");
    this.node = node;
    this.root = target;
    live.add(this);
    // Settings changes reach the view at once in the app (they come from a
    // Settings control's event, which flushes); here they flush too. Added
    // after mount, so the view's own listener has run first.
    this.#unsubscribeChat = chat.subscribe(() => flushSync());
  }

  /** Draw `session` as the store has it now, and show the view; `known`
   *  says the store knows what its transcript holds. */
  update(
    session: SessionMeta,
    transcript: TranscriptState,
    handlers: ControlHandlers,
    pending: readonly InteractionFrame[],
    catalog: SessionCatalog,
    machineLabel?: string,
    machineOffline = false,
    machineId?: string,
    pref?: SessionPref,
    machineLoading = false,
    features?: ReadonlySet<string>,
    known = true,
  ): void {
    this.#props.handlers = handlers;
    this.#props.connection = handlers.connectionStatus?.();
    this.#props.shown = true;
    this.#props.data = {
      session,
      transcript,
      known,
      pending,
      // A drawn session's catalog is the one its machine sent.
      catalog: { state: "ready", value: catalog },
      machineLabel,
      machineOffline,
      machineId,
      pref,
      machineLoading,
      features,
    };
    flushSync();
  }

  /** Another session shows. */
  hide(): void {
    this.#props.shown = false;
    flushSync();
  }

  hasDraft(): boolean {
    return this.#instance.hasDraft();
  }

  dispose(): void {
    live.delete(this);
    this.#unsubscribeChat();
    void unmount(this.#instance);
    this.node.remove();
  }
}
