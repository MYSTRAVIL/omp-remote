/// <reference lib="dom" />
import type { Loadable } from "@mystravil/hardpoint";
import type { InteractionFrame, SessionMeta } from "@omp-remote/protocol";
import { flushSync, unmount } from "svelte";
import type { Activity } from "../../src/core/omp-orbs";
import type { SessionPulse } from "../../src/core/session-activity";
import type { SessionPref } from "../../src/core/session-prefs";
import type { MachineNode } from "../../src/core/session-tree";
import type { PendingSpawn, SessionCatalog } from "../../src/core/store";
import type { TranscriptState } from "../../src/core/transcript";
import {
  type AppControls,
  type AppProps,
  mountApp,
} from "../../src/ui/app-root";
import type { ControlHandlers } from "../../src/ui/handlers";
import { islandProps } from "../../src/ui/island-props.svelte";
import type { SignInProps } from "../../src/ui/shell/sign-in";
import type {
  WorkspaceStore,
  WorkspaceUpdate,
} from "../../src/ui/shell/workspace";
import type { Subscribable } from "../../src/ui/tracker.svelte";

// Test drivers for `App.svelte`. `mountWorkspace` mounts it for a store the
// way main.ts does. The `render…` functions draw one screen state into a
// root, as the hand-built shell's functions of those names did: the first
// call mounts the app there, later calls change what its store holds.

type Pulse = (sessionId: string) => SessionPulse | null;
type Orb = (sessionId: string) => Activity | null;

/** Every app these drivers mounted, and its root, until `unmountApps`. */
const mounted: { app: AppControls; root: HTMLElement }[] = [];

/** Unmount every app the drivers here mounted. Call it in `afterEach`: an app
 *  left mounted keeps its effects, and Svelte work it queued (a batch flush, a
 *  transition's start) can run after the test file has unregistered its DOM
 *  and fail there. `flushSync` runs that queued work now, while the DOM is
 *  still there. A later draw into the same root mounts a new app. */
export function unmountApps(): void {
  flushSync();
  for (const { app, root } of mounted.splice(0)) {
    drawn.delete(root);
    // `mountApp` returns `mount`'s instance under its exported-API type.
    void unmount(app as unknown as Record<string, unknown>);
  }
  flushSync();
}

function mountTracked(root: HTMLElement, props: AppProps): AppControls {
  const app = mountApp(root, props);
  mounted.push({ app, root });
  return app;
}

/** The rail's data, as a draw passes it. */
export interface Rail {
  tree: MachineNode[];
  sessionPulse: Pulse;
  orbState: Orb;
  connecting?: boolean;
}

/** The app signed in on `store`, as main.ts mounts it, in a fresh root on the body. */
export function mountWorkspace(
  store: WorkspaceStore & Subscribable,
  handlers: ControlHandlers,
  options: {
    sessionPulse?: Pulse;
    orbState?: Orb;
    update?: WorkspaceUpdate;
  } = {},
): { root: HTMLElement; app: AppControls; props: AppProps } {
  const root = document.createElement("div");
  document.body.append(root);
  const props = islandProps<AppProps>({
    signIn: undefined,
    workspace: {
      store,
      changes: store,
      handlers,
      sessionPulse: options.sessionPulse ?? (() => null),
      orbState: options.orbState ?? (() => null),
      connection: handlers.connectionStatus?.(),
      update: options.update,
    },
  });
  const app = mountTracked(root, props);
  flushSync();
  return { root, app, props };
}

/** One screen state, set outright by a draw. */
class DrawnStore implements WorkspaceStore, Subscribable {
  rail: MachineNode[] = [];
  railConnecting = false;
  shown:
    | {
        session: SessionMeta;
        transcript: TranscriptState;
        pending: readonly InteractionFrame[];
        catalog: SessionCatalog;
        pref: SessionPref | undefined;
      }
    | undefined;
  spawn: PendingSpawn | undefined;
  /** The prompts drawn as held for the link, by `clientId`. */
  held: ReadonlySet<string> = new Set();
  readonly #listeners = new Set<() => void>();

  tree(): MachineNode[] {
    return this.rail;
  }
  connecting(): boolean {
    return this.railConnecting;
  }
  selectedSession(): SessionMeta | undefined {
    return this.shown?.session;
  }
  pendingSpawn(): PendingSpawn | undefined {
    return this.spawn;
  }
  transcriptFor(sessionId: string): TranscriptState | undefined {
    return this.#open(sessionId)?.transcript;
  }
  /** A drawn session shows what the store holds: its transcript is known. */
  transcriptKnown(): boolean {
    return true;
  }
  pendingInteractions(sessionId: string): readonly InteractionFrame[] {
    return this.#open(sessionId)?.pending ?? [];
  }
  /** A drawn session's catalog is the one its machine sent. */
  catalogFor(sessionId: string): Loadable<SessionCatalog> {
    return {
      state: "ready",
      value: this.#open(sessionId)?.catalog ?? { models: [], roles: [] },
    };
  }
  sessionPref(sessionId: string): SessionPref | undefined {
    return this.#open(sessionId)?.pref;
  }
  heldPrompts(): ReadonlySet<string> {
    return this.held;
  }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  /**
   * Show what this store holds now, as a frame's store change does in the
   * app: the workspace mounts first (on the first draw), then hears the change.
   */
  draw(): void {
    flushSync();
    for (const listener of [...this.#listeners]) listener();
    flushSync();
  }
  #open(sessionId: string) {
    return this.shown?.session.id === sessionId ? this.shown : undefined;
  }
}

interface Drawn {
  props: AppProps;
  app: AppControls;
  store: DrawnStore;
}

const drawn = new WeakMap<HTMLElement, Drawn>();

function appIn(root: HTMLElement): Drawn {
  let screen = drawn.get(root);
  if (screen === undefined) {
    const props = islandProps<AppProps>({
      signIn: undefined,
      workspace: undefined,
    });
    screen = { props, app: mountTracked(root, props), store: new DrawnStore() };
    drawn.set(root, screen);
  }
  return screen;
}

/** The workspace in `root` (in place of a sign-in screen), drawn for `handlers`. */
function workspaceIn(
  root: HTMLElement,
  handlers: ControlHandlers,
  rail: Rail | undefined,
): DrawnStore {
  const screen = appIn(root);
  const { store } = screen;
  if (rail !== undefined) {
    store.rail = rail.tree;
    store.railConnecting = rail.connecting === true;
  }
  screen.props.signIn = undefined;
  const workspace = screen.props.workspace;
  if (workspace === undefined)
    screen.props.workspace = {
      store,
      changes: store,
      handlers,
      sessionPulse: rail?.sessionPulse ?? (() => null),
      orbState: rail?.orbState ?? (() => null),
      connection: handlers.connectionStatus?.(),
    };
  else {
    workspace.handlers = handlers;
    workspace.connection = handlers.connectionStatus?.();
    if (rail !== undefined) {
      workspace.sessionPulse = rail.sessionPulse;
      workspace.orbState = rail.orbState;
    }
  }
  return store;
}

/** The workspace with no session open: the rail and the landing. */
export function renderTree(
  root: HTMLElement,
  tree: MachineNode[],
  handlers: ControlHandlers,
  sessionPulse: Pulse = () => null,
  orbState: Orb = () => null,
  connecting = false,
): void {
  const store = workspaceIn(root, handlers, {
    tree,
    sessionPulse,
    orbState,
    connecting,
  });
  store.shown = undefined;
  store.spawn = undefined;
  store.draw();
}

/** The workspace with `session` open; the rail changes only with `navigation`. */
export function renderSessionView(
  root: HTMLElement,
  session: SessionMeta,
  transcript: TranscriptState,
  handlers: ControlHandlers,
  pending: readonly InteractionFrame[] = [],
  catalog: SessionCatalog = { models: [], roles: [] },
  navigation?: Rail,
  pref?: SessionPref,
): void {
  const store = workspaceIn(root, handlers, navigation);
  store.shown = { session, transcript, pending, catalog, pref };
  store.spawn = undefined;
  store.draw();
}

/** The workspace waiting for `pending` to start; the rail changes only with `navigation`. */
export function renderSpawnPending(
  root: HTMLElement,
  pending: PendingSpawn,
  handlers: ControlHandlers,
  navigation?: Rail,
): void {
  const store = workspaceIn(root, handlers, navigation);
  store.shown = undefined;
  store.spawn = pending;
  store.draw();
}

/** The sign-in screen in `root`, in place of the workspace: each call draws a fresh one. */
export function renderLoginView(root: HTMLElement, props: SignInProps): void {
  appIn(root).props.signIn = props;
  flushSync();
}

/** Whether a session view in `root` holds input a reload would lose. */
export function hasUnsentDraft(root: HTMLElement): boolean {
  return drawn.get(root)?.app.hasDraft() ?? false;
}

/** The rail: brand, session list and its New session, Usage and Settings. */
export function workspaceRail(root: ParentNode): HTMLElement {
  const rail = root.querySelector<HTMLElement>(
    'aside[aria-label="Workspace navigation"]',
  );
  if (!rail) throw new Error("no workspace rail");
  return rail;
}

/** The rail's list of machines, projects and sessions. */
export function sessionList(root: ParentNode): HTMLElement {
  const nav = root.querySelector<HTMLElement>(
    'nav[aria-label="Machines, projects, and sessions"]',
  );
  if (!nav) throw new Error("no session list");
  return nav;
}

/** The workspace's main content: the open session, a pending start or the landing. */
export function workspaceContent(root: ParentNode): HTMLElement {
  const main = root.querySelector<HTMLElement>("main");
  if (!main) throw new Error("no workspace content");
  return main;
}

/** The button in `scope` named `name` (its aria-label, else its text). */
export function buttonNamed(
  scope: ParentNode,
  name: string,
): HTMLButtonElement {
  const button = [...scope.querySelectorAll("button")].find(
    (node) =>
      (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name,
  );
  if (!button) throw new Error(`no button named ${name}`);
  return button;
}
