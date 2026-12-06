import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { flushSync, tick } from "svelte";
import { AppearancePreferences } from "../src/core/appearance-preferences";
import {
  type AuthDeps,
  type Passkey,
  listPasskeys,
  registerPasskey,
  revokeMachine,
  revokePasskey,
  setPasswordSignIn,
  signOutEverywhere,
} from "../src/core/auth";
import { installSessionHistory } from "../src/core/history-nav";
import { MachineLabels } from "../src/core/machine-labels";
import { MachinePresence } from "../src/core/machine-presence";
import type { MachineNode } from "../src/core/session-tree";
import { SignInPreferences } from "../src/core/sign-in-preferences";
import { AppStore } from "../src/core/store";
import type { AccountControls, ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import {
  openSettingsPage,
  settingsBack,
  settingsCategories,
} from "./fixtures/settings";
import { renderLoginView, renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file so happy-dom's globals never leak into the
// crypto/WebSocket-based suites in the same process.
beforeAll(() => GlobalRegistrator.register());
afterAll(unregisterDom);
afterEach(() => {
  unmountApps();
  document.body.replaceChildren();
});
// Launch defaults persist in this device's storage.
beforeEach(() => localStorage.clear());

function machine(machineId: string): MachineNode {
  return { machineId, label: machineId, projects: [] };
}

/**
 * Mount the workspace the way main.ts does: selection and overlays go through
 * the real session history, here over a fake browser history. Handlers the
 * test doesn't pass stay undefined, as in local dev mode.
 */
function workspace(
  tree: () => MachineNode[],
  overrides: Partial<ControlHandlers> = {},
) {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  const handlers: ControlHandlers = {
    onSelect: (id) => nav.open(id),
    onBack: () => nav.back(),
    onOverlay: (close) => nav.overlay(close),
    onPrompt: async () => true,
    onInterrupt: async () => true,
    onServiceTier: async () => true,
    onSetModel: async () => true,
    onSetThinkingLevel: async () => true,
    onCompact: async () => true,
    onCloseSession: async () => true,
    onUpload: async () => "resource",
    onSpawn: async () => true,
    onCancelSpawn: () => {},
    onInteractionReply: async () => true,
    onRenameMachine: () => true,
    ...overrides,
  };
  const root = document.createElement("div");
  document.body.append(root);
  const draw = () => renderTree(root, tree(), handlers);
  draw();
  return { root, history, draw };
}

const visible = (node: Element): boolean => node.closest("[hidden]") === null;

/** Visible buttons by accessible name, as a user finds them. */
function buttonNames(scope: ParentNode): string[] {
  return [...scope.querySelectorAll("button")]
    .filter(visible)
    .map((node) => node.getAttribute("aria-label") ?? node.textContent ?? "");
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find(
    (node) =>
      visible(node) &&
      (node.getAttribute("aria-label") ?? node.textContent) === name,
  );
  if (!match) throw new Error(`no visible button named "${name}"`);
  return match;
}

/**
 * The open dialog whose accessible name is `title`. Hardpoint dialogs portal
 * to the body and exist only while open; the first open mounts its layers
 * one tick after the click that asked for it.
 */
async function dialog(title: string): Promise<HTMLElement> {
  flushSync();
  await tick();
  const match = openDialog(title);
  if (!match) throw new Error(`no open dialog titled "${title}"`);
  return match;
}

function openDialog(title: string): HTMLElement | undefined {
  flushSync();
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === title,
  );
}

/** Which of Settings and About are open. */
function openDialogs(): [boolean, boolean] {
  return [
    openDialog("Settings") !== undefined,
    openDialog("About") !== undefined,
  ];
}

/** Machine names as the rail's navigation shows them. */
function railMachines(root: HTMLElement): string[] {
  return [...root.querySelectorAll("nav .machine")].map(
    (node) => node.textContent ?? "",
  );
}

test("Sign out sits in Settings > Account, and signing out there leaves history balanced", async () => {
  let signedOut = 0;
  const { root, history } = workspace(() => [machine("m1")], {
    onSignOut: () => {
      signedOut += 1;
      // As main.ts does: the login screen replaces the workspace.
      renderLoginView(root, {
        methods: { password: true, passkey: false },
        passkeyAvailable: false,
        onPasswordLogin: async () => ({
          ok: false,
          reason: "wrong-password",
        }),
        onPasskeyLogin: async () => false,
      });
    },
  });
  buttonNamed(root, "Settings").click();
  expect(history.position()).toBe(1);
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Account");
  expect(history.position()).toBe(2);
  // One tap only asks: nothing signs out until it is confirmed.
  buttonNamed(settings, "Sign out").click();
  expect(signedOut).toBe(0);
  expect(settings.textContent).toContain("Sign out of this device?");
  buttonNamed(settings, "Sign out").click();
  history.flush();
  expect(signedOut).toBe(1);
  expect(history.position()).toBe(0);
});

test("Cancel in the Sign out question keeps this device signed in", async () => {
  let signedOut = 0;
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {
      signedOut += 1;
    },
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Account");
  buttonNamed(settings, "Sign out").click();
  buttonNamed(settings, "Cancel").click();
  expect(signedOut).toBe(0);
  // The question folds back to the plain button.
  buttonNamed(settings, "Sign out");
});

test("local dev (no sign-in) has no Account in the category list", async () => {
  const { root } = workspace(() => [machine("m1")]);
  buttonNamed(root, "Settings").click();
  const names = settingsCategories(await dialog("Settings"));
  expect(names).not.toContain("Account");
  expect(names).toContain("Machines");
});

test("local dev mode (no sign-out or forget path) hides Account and Forget but keeps Rename", async () => {
  const { root } = workspace(() => [machine("m1")]);
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  // Sign out lives on the Account page, which the list leaves out.
  expect(settingsCategories(settings)).not.toContain("Account");
  const names = buttonNames(openSettingsPage(settings, "Machines"));
  expect(names).toContain("Rename m1");
  expect(names).not.toContain("Sign out");
  expect(names).not.toContain("Forget m1 on this device");
});

test("Forget asks first: cancelling keeps the machine, confirming forgets only that one", async () => {
  const forgotten: string[] = [];
  const { root } = workspace(() => [machine("m1"), machine("m2")], {
    onForgetMachine: async (machineId) => {
      forgotten.push(machineId);
      return true;
    },
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");

  buttonNamed(settings, "Forget m1 on this device").click();
  // The confirm step takes keyboard focus, starting on the safe choice.
  const cancel = buttonNamed(settings, "Cancel");
  expect(document.activeElement).toBe(cancel);
  cancel.click();
  expect(forgotten).toEqual([]);

  buttonNamed(settings, "Forget m1 on this device").click();
  buttonNamed(settings, "Forget machine").click();
  expect(forgotten).toEqual(["m1"]);
});

test("a paired machine that is offline is still listed and can be forgotten", async () => {
  const forgotten: string[] = [];
  const { root } = workspace(() => [machine("m1")], {
    onForgetMachine: async (machineId) => {
      forgotten.push(machineId);
      return true;
    },
    pairedMachines: () =>
      new Map([
        ["m1", "m1"],
        ["retired", "Old laptop"],
      ]),
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");
  const names = buttonNames(settings);
  // Online machines are not listed twice.
  expect(names.filter((name) => name === "Rename m1")).toHaveLength(1);
  expect(names).toContain("Rename Old laptop");

  buttonNamed(settings, "Forget Old laptop on this device").click();
  buttonNamed(settings, "Forget machine").click();
  expect(forgotten).toEqual(["retired"]);
});

test("Escape in a rename or forget step backs out of that step only; at rest it closes Settings", async () => {
  const { root, history } = workspace(() => [machine("m1")], {
    onForgetMachine: async () => true,
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");
  const pressEscape = (): void => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    history.flush();
  };

  buttonNamed(settings, "Rename m1").click();
  pressEscape();
  expect(openDialogs()).toEqual([true, false]);
  // Focus returns to the button that opened the step.
  expect(document.activeElement).toBe(buttonNamed(settings, "Rename m1"));

  buttonNamed(settings, "Forget m1 on this device").click();
  pressEscape();
  expect(openDialogs()).toEqual([true, false]);
  expect(document.activeElement).toBe(
    buttonNamed(settings, "Forget m1 on this device"),
  );

  pressEscape();
  expect(openDialogs()).toEqual([false, false]);
  expect(history.position()).toBe(0);
});

test("Pair a machine opens Settings on the pairing code; a failed pair says so in main's status line", async () => {
  // main.ts keeps its pairing status line in the body while no form shows it.
  const line = document.createElement("p");
  line.className = "pair-status";
  document.body.append(line);
  const tried: string[] = [];
  const { root, history } = workspace(() => [], {
    onPair: async (code) => {
      tried.push(code);
      throw new Error("relay down");
    },
  });
  buttonNamed(root, "Pair a machine").click();
  const settings = await dialog("Settings");
  const code = document.activeElement;
  if (!(code instanceof HTMLInputElement))
    throw new Error("the pairing code field has no focus");
  expect(code.labels?.[0]?.textContent).toBe("Pairing code");
  expect(code.form?.contains(line)).toBe(true);

  code.value = " ABCD-2345 ";
  code.dispatchEvent(new Event("input", { bubbles: true }));
  code.form?.requestSubmit();
  expect(tried).toEqual(["ABCD-2345"]);
  await until(line, () => line.textContent !== "");
  expect(line.textContent).toBe(
    "Pairing failed. Check the code and try again.",
  );

  buttonNamed(settings, "Close settings").click();
  history.flush();
  expect(openDialogs()).toEqual([false, false]);
  // Back in the body for the next time Settings opens.
  expect(line.parentElement).toBe(document.body);
});

test("a forgotten machine is no longer the default machine when it is paired again", async () => {
  let machines = [machine("m1"), machine("m2")];
  const forgetting = Promise.withResolvers<boolean>();
  const { root, draw } = workspace(() => machines, {
    onForgetMachine: () => forgetting.promise,
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  /** Open New sessions and return its Default machine select. */
  const openDefaultMachine = (): HTMLSelectElement => {
    const select = [
      ...openSettingsPage(settings, "New sessions").querySelectorAll("select"),
    ].find((node) => node.labels?.[0]?.textContent === "Default machine");
    if (!select) throw new Error("no default machine select");
    return select;
  };
  const chosen = openDefaultMachine();
  chosen.value = "m1";
  chosen.dispatchEvent(new Event("change", { bubbles: true }));
  settingsBack(settings);

  openSettingsPage(settings, "Machines");
  buttonNamed(settings, "Forget m1 on this device").click();
  buttonNamed(settings, "Forget machine").click();
  machines = [machine("m2")];
  draw();
  forgetting.resolve(true);
  await forgetting.promise;
  settingsBack(settings);

  const defaultMachine = openDefaultMachine();
  machines = [machine("m1"), machine("m2")];
  draw();
  flushSync();
  expect(defaultMachine.value).toBe("");
});

test("a name saved in Settings shows in the rail; saving it empty restores the machine ID", async () => {
  const stored = new Map<string, string>();
  const labels = new MachineLabels({
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => {
      stored.set(key, value);
    },
  });
  const store = new AppStore();
  store.setMachineList(["m1"]);
  // The rail lists a machine only while it has a session.
  store.applyFrame("m1", {
    t: "sessions",
    sessions: [
      {
        id: "s1",
        cwd: "/work/app",
        project: "app",
        model: "m",
        title: "T",
        pid: 1,
        startedAt: 1,
      },
    ],
  });
  const { root, draw } = workspace(() => store.tree(), {
    onRenameMachine: (machineId, label) => {
      const saved = labels.rename(machineId, label);
      store.setMachineLabels(labels.names);
      return saved;
    },
  });
  store.subscribe(draw);
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");

  const rename = (button: string, name: string): void => {
    buttonNamed(settings, button).click();
    const field = document.activeElement;
    if (!(field instanceof HTMLInputElement))
      throw new Error("Rename did not focus the name field");
    field.value = name;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.form?.requestSubmit();
  };
  rename("Rename m1", "Desk");
  expect(railMachines(root)).toEqual(["Desk"]);
  rename("Rename Desk", "");
  expect(railMachines(root)).toEqual(["m1"]);
});

test("About opens over Settings; back, Close and Back to settings each return to Settings with history balanced", async () => {
  const { root, history } = workspace(() => [machine("m1")]);
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  expect(history.position()).toBe(1);
  openSettingsPage(settings, "About");
  expect(history.position()).toBe(2);

  buttonNamed(settings, "How your data is protected").click();
  // About's Dialog mounts its layers one tick after its first open.
  flushSync();
  await tick();
  expect(openDialogs()).toEqual([true, true]);
  expect(history.position()).toBe(3);
  pressBack(history);
  expect(openDialogs()).toEqual([true, false]);
  expect(history.position()).toBe(2);

  for (const leave of ["Close about", "Back to settings"]) {
    buttonNamed(settings, "How your data is protected").click();
    buttonNamed(await dialog("About"), leave).click();
    history.flush();
    expect(openDialogs()).toEqual([true, false]);
    expect(history.position()).toBe(2);
  }

  buttonNamed(settings, "Close settings").click();
  history.flush();
  expect(openDialogs()).toEqual([false, false]);
  expect(history.position()).toBe(0);
});

test("Machines shows each machine online, or when this device last saw it, and that record survives a reload", async () => {
  const stored = new Map<string, string>();
  const storage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => {
      stored.set(key, value);
    },
  };
  const seenAt = Date.now() - 5 * 60_000;
  const store = new AppStore(
    () => seenAt,
    undefined,
    undefined,
    new MachinePresence(storage),
  );
  store.setMachineList(["m1", "m2"]);
  // m1 leaves; m2 stays online.
  store.setMachineList(["m2"]);
  const reloaded = new MachinePresence(storage);
  expect(reloaded.lastSeen("m1")).toBe(seenAt);

  const { root } = workspace(() => store.tree(), {
    pairedMachines: () =>
      new Map([
        ["m1", "m1"],
        ["m2", "m2"],
        ["m3", "m3"],
      ]),
    machineLastSeen: (machineId) => reloaded.lastSeen(machineId),
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");
  /** The text of the element `node` points to with `attribute`. */
  const referenced = (node: Element, attribute: string): string =>
    document.getElementById(node.getAttribute(attribute) ?? "")?.textContent ??
    "";
  const machines = [...settings.querySelectorAll("ul")].find(
    (node) => node.getAttribute("aria-label") === "Machines",
  );
  /** A machine's row in the list, found by its name; its description is the status. */
  const status = (name: string): string => {
    const row = [...(machines?.children ?? [])].find(
      (node) => referenced(node, "aria-labelledby") === name,
    );
    return row ? referenced(row, "aria-describedby") : "";
  };
  expect(status("m1")).toBe("Last seen 5 minutes ago");
  expect(status("m2")).toBe("Online · 0 sessions");
  expect(status("m3")).toBe("Not seen online on this device yet");
});

const PASSKEYS = "/auth/account/passkeys";
const CHALLENGE = "/auth/account/challenge";
const REVOKE = "/auth/account/passkeys/revoke";
const EVERYWHERE = "/auth/account/sign-out-everywhere";
/** The passkey this device signed in with. */
const DESK: Passkey = {
  id: "desk0001",
  createdAt: Date.UTC(2026, 8, 7, 12),
  lastUsedAt: Date.now() - 5 * 60_000,
  current: true,
};
/** Another device's passkey, registered before the relay kept dates. */
const PHONE: Passkey = {
  id: "phone002",
  createdAt: null,
  lastUsedAt: null,
  current: false,
};

/**
 * This device's account over the real passkey API client, against a relay
 * double answering each route from `answers` (404 when absent; status 200
 * unless given). Every relay call and passkey prompt lands in `log`, in order.
 */
function relayAccount(
  answers: Record<string, { status?: number; body: unknown }>,
  log: string[] = [],
): AccountControls {
  const deps: AuthDeps = {
    baseUrl: "https://relay.test",
    fetch: (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      log.push(path);
      const answer = answers[path];
      return new Response(
        JSON.stringify(answer?.body ?? { error: "not found" }),
        {
          status: answer === undefined ? 404 : (answer.status ?? 200),
          headers: { "content-type": "application/json" },
        },
      );
    }) as AuthDeps["fetch"],
    startRegistration: (async () => {
      throw new Error("unused");
    }) as unknown as AuthDeps["startRegistration"],
    startAuthentication: (async () => {
      log.push("passkey prompt");
      return { id: "cred", rawId: "cred", response: {}, type: "public-key" };
    }) as unknown as AuthDeps["startAuthentication"],
  };
  return {
    method: "passkey",
    passkeyAvailable: true,
    // Canned, so the log holds only the passkey requests these tests follow.
    methods: async () => ({ password: true, passkey: true }),
    passkeys: () => listPasskeys(deps, "sess.tok"),
    revokePasskey: (id, check) => revokePasskey(deps, "sess.tok", id, check),
    addPasskey: (check) => registerPasskey(deps, "sess.tok", check),
    machines: async () => [],
    revokeMachine: (id, check) => revokeMachine(deps, "sess.tok", id, check),
    setPasswordSignIn: (enabled, check) =>
      setPasswordSignIn(deps, "sess.tok", enabled, check),
    signOutEverywhere: (check) => signOutEverywhere(deps, "sess.tok", check),
  };
}

const stepUp = { body: { flowId: "f", options: { challenge: "c" } } };

/** Resolves once `holds()`, checked again after every change under `scope`. */
function until(scope: Node, holds: () => boolean): Promise<void> {
  const reached = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (!holds()) return;
    observer.disconnect();
    reached.resolve();
  });
  observer.observe(scope, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  if (holds()) {
    observer.disconnect();
    reached.resolve();
  }
  return reached.promise;
}

/** The rows of the list named "Passkeys", in order. */
function passkeyRows(settings: HTMLElement): Element[] {
  const list = [...settings.querySelectorAll("ul")].find(
    (node) =>
      document.getElementById(node.getAttribute("aria-labelledby") ?? "")
        ?.textContent === "Passkeys",
  );
  return list ? [...list.children] : [];
}

/** What a row shows: its text without the parts that are hidden. */
function shownText(node: Element): string {
  const copy = node.cloneNode(true);
  if (!(copy instanceof Element)) return "";
  for (const hidden of copy.querySelectorAll("[hidden]")) hidden.remove();
  return copy.textContent ?? "";
}

/** Open Settings at Account and wait for its passkey list to show `count` rows. */
async function openAccount(
  root: HTMLElement,
  count: number,
): Promise<HTMLElement> {
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Account");
  await until(settings, () => passkeyRows(settings).length === count);
  return settings;
}

test("Account lists each passkey with its dates, unknown where the relay has none, and marks this device's", async () => {
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    account: relayAccount({
      [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } },
    }),
  });
  const settings = await openAccount(root, 2);
  const [phone, desk] = passkeyRows(settings).map(shownText);
  expect(phone).toContain("Created unknown · Last used unknown");
  expect(phone).not.toContain("This device");
  expect(desk).toContain("This device");
  expect(desk).toContain("Last used 5 minutes ago");
});

test("Account writes a passkey's creation and a machine's joining as a date in the chosen format, with the whole moment as the tooltip", async () => {
  const appearance = new AppearancePreferences();
  appearance.setTimeFormat("day-first");
  // Local times in an earlier year: the date shows its year.
  const created = new Date(2025, 8, 7, 12, 30).getTime();
  const joined = new Date(2025, 8, 2, 8, 5).getTime();
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    appearance,
    account: {
      ...relayAccount({
        [PASSKEYS]: { body: { passkeys: [{ ...DESK, createdAt: created }] } },
      }),
      machines: async () => [
        { machineId: "nas", joinedAt: joined, online: true },
      ],
    },
  });
  const settings = await openAccount(root, 1);
  await until(settings, () => shownText(settings).includes("nas"));
  const time = (at: number): [string, string] | undefined => {
    const node = [...settings.querySelectorAll("time")].find(
      (candidate) => candidate.dateTime === new Date(at).toISOString(),
    );
    return node && [node.textContent ?? "", node.title];
  };
  expect(time(created)).toEqual(["7 Sep 2025", "7 Sep 2025, 12:30"]);
  expect(time(joined)).toEqual(["2 Sep 2025", "2 Sep 2025, 08:05"]);
});

test("revoking this device's passkey asks first, then checks a passkey, then signs this device out", async () => {
  const log: string[] = [];
  const signedOut = Promise.withResolvers<void>();
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => signedOut.resolve(),
    account: relayAccount(
      {
        [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } },
        [CHALLENGE]: stepUp,
        [REVOKE]: { body: { revoked: true, signedOut: true } },
      },
      log,
    ),
  });
  const settings = await openAccount(root, 2);

  buttonNamed(
    settings,
    "Revoke passkey desk0001, this device's passkey",
  ).click();
  // The confirm step takes focus on the safe choice; nothing is sent yet.
  expect(document.activeElement).toBe(buttonNamed(settings, "Cancel"));
  expect(log).toEqual([PASSKEYS]);

  buttonNamed(settings, "Revoke passkey").click();
  await signedOut.promise;
  expect(log).toEqual([PASSKEYS, CHALLENGE, "passkey prompt", REVOKE]);
});

test("revoking another passkey keeps this device signed in; with one left, Revoke is off and says why", async () => {
  let signOuts = 0;
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {
      signOuts += 1;
    },
    account: relayAccount({
      [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } },
      [CHALLENGE]: stepUp,
      [REVOKE]: { body: { revoked: true, signedOut: false } },
    }),
  });
  const settings = await openAccount(root, 2);

  buttonNamed(settings, "Revoke passkey phone002").click();
  buttonNamed(settings, "Revoke passkey").click();
  await until(settings, () => passkeyRows(settings).length === 1);
  expect(signOuts).toBe(0);
  const revoke = buttonNamed(
    settings,
    "Revoke passkey desk0001, this device's passkey",
  );
  expect(revoke.disabled).toBe(true);
  // The reason is on screen and read out with the button.
  const reason = document.getElementById(
    revoke.getAttribute("aria-describedby") ?? "",
  );
  expect(reason?.textContent).toBe("You can't remove your only passkey.");
  expect(reason?.closest("[hidden]")).toBeNull();
});

test("a failed passkey check says so, signs nothing out, and keeps the step open to try again", async () => {
  let signOuts = 0;
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {
      signOuts += 1;
    },
    account: relayAccount({
      [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } },
      [CHALLENGE]: stepUp,
      [REVOKE]: { status: 403, body: { error: "passkey check failed" } },
    }),
  });
  const settings = await openAccount(root, 2);

  buttonNamed(settings, "Revoke passkey phone002").click();
  buttonNamed(settings, "Revoke passkey").click();
  await until(
    settings,
    () => settings.textContent?.includes("Passkey check failed") ?? false,
  );
  expect(signOuts).toBe(0);
  expect(passkeyRows(settings)).toHaveLength(2);
  expect(document.activeElement).toBe(buttonNamed(settings, "Revoke passkey"));
});

test("Sign out everywhere says it includes this device, asks first, then checks a passkey and signs this device out", async () => {
  const log: string[] = [];
  const signedOut = Promise.withResolvers<void>();
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => signedOut.resolve(),
    account: relayAccount(
      {
        [PASSKEYS]: { body: { passkeys: [DESK] } },
        [CHALLENGE]: stepUp,
        [EVERYWHERE]: { body: { signedOut: true } },
      },
      log,
    ),
  });
  const settings = await openAccount(root, 1);

  buttonNamed(settings, "Sign out everywhere, including this device").click();
  expect(document.activeElement).toBe(buttonNamed(settings, "Cancel"));
  expect(log).toEqual([PASSKEYS]);

  buttonNamed(settings, "Sign out everywhere").click();
  await signedOut.promise;
  expect(log).toEqual([PASSKEYS, CHALLENGE, "passkey prompt", EVERYWHERE]);
});

test("a sign-in the relay already ended (401) signs this device out instead of offering a retry", async () => {
  const signedOut = Promise.withResolvers<string | undefined>();
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: (notice) => signedOut.resolve(notice),
    account: relayAccount({
      [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } },
      [CHALLENGE]: stepUp,
      [REVOKE]: { status: 401, body: { error: "unauthorized" } },
    }),
  });
  const settings = await openAccount(root, 2);

  buttonNamed(settings, "Revoke passkey phone002").click();
  buttonNamed(settings, "Revoke passkey").click();
  expect(await signedOut.promise).toContain("has ended");
});

test("Settings > Machines shows each machine's away time, and a new one is saved for that machine", async () => {
  const chosen = new Map([["m1", 300]]);
  const saved: [string, number][] = [];
  const { root } = workspace(() => [machine("m1"), machine("m2")], {
    notifyAway: {
      awaySec: (machineId) => chosen.get(machineId) ?? 120,
      setAwaySec: (machineId, awaySec) => {
        saved.push([machineId, awaySec]);
        chosen.set(machineId, awaySec);
        return true;
      },
    },
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Machines");
  const picker = (name: string): HTMLSelectElement => {
    const select = settings.querySelector<HTMLSelectElement>(
      `select[aria-label="Notify when away from ${name} for"]`,
    );
    if (!select || !visible(select)) throw new Error(`no picker for ${name}`);
    return select;
  };
  expect(picker("m1").value).toBe("300");
  expect(picker("m2").value).toBe("120");

  picker("m2").value = "0";
  picker("m2").dispatchEvent(new Event("change", { bubbles: true }));
  expect(saved).toEqual([["m2", 0]]);
  flushSync();
  expect(settings.textContent).toContain(
    "m2 pushes whenever a session needs you.",
  );
});

test("without push (local dev), Settings > Machines offers no away time", async () => {
  const { root } = workspace(() => [machine("m1")]);
  buttonNamed(root, "Settings").click();
  const select = openSettingsPage(
    await dialog("Settings"),
    "Machines",
  ).querySelector('select[aria-label="Notify when away from m1 for"]');
  expect(select === null || !visible(select)).toBe(true);
});

/** Run `body` with the page's secure-context flag set to `secure`. */
async function withSecureContext(
  secure: boolean,
  body: () => Promise<void>,
): Promise<void> {
  const before = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  Object.defineProperty(globalThis, "isSecureContext", {
    value: secure,
    configurable: true,
  });
  try {
    await body();
  } finally {
    if (before) Object.defineProperty(globalThis, "isSecureContext", before);
    else Reflect.deleteProperty(globalThis, "isSecureContext");
  }
}

const HTTP_NOTICE = "Served over HTTP: push, install and passkeys are off.";

test("Settings on plain HTTP says once what is off and where HTTPS is explained; on HTTPS it says nothing", async () => {
  for (const secure of [false, true])
    await withSecureContext(secure, async () => {
      const { root } = workspace(() => [machine("m1")], {
        onSignOut: () => {},
        account: relayAccount({ [PASSKEYS]: { body: { passkeys: [DESK] } } }),
      });
      const settings = await openAccount(root, 1);
      const notices = [...settings.querySelectorAll("p")].filter(
        (node) => visible(node) && node.textContent === HTTP_NOTICE,
      );
      expect(notices).toHaveLength(secure ? 0 : 1);
      expect(shownText(settings).includes("docs/SELF-HOSTING.md")).toBe(
        !secure,
      );
      // Settings portals to the body: clear it with the workspace.
      document.body.replaceChildren();
    });
});

test("the server's machines are listed; Revoke asks, takes the password after a password sign-in, and removes the row", async () => {
  const revoked: [string, unknown][] = [];
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    account: {
      ...relayAccount({ [PASSKEYS]: { body: { passkeys: [] } } }),
      method: "password",
      machines: async () => [
        { machineId: "desk", joinedAt: Date.UTC(2026, 8, 1), online: true },
        {
          machineId: "nas",
          joinedAt: Date.UTC(2026, 8, 2),
          lastSeenAt: Date.now() - 60 * 60_000,
          online: false,
        },
      ],
      revokeMachine: async (machineId, check) => {
        revoked.push([machineId, check]);
      },
    },
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Account");
  await until(settings, () => buttonNames(settings).includes("Revoke nas"));
  expect(buttonNames(settings)).toContain("Revoke desk");

  buttonNamed(settings, "Revoke nas").click();
  expect(revoked).toEqual([]);
  // No password yet: confirming waits for it instead of sending anything.
  buttonNamed(settings, "Revoke machine").click();
  const password = [...settings.querySelectorAll("input[type=password]")].find(
    (node): node is HTMLInputElement =>
      node instanceof HTMLInputElement && visible(node),
  );
  if (!password) throw new Error("the step asks for no password");
  expect(document.activeElement).toBe(password);
  expect(revoked).toEqual([]);

  password.value = "correct horse";
  // As typing does: the field hears it.
  password.dispatchEvent(new Event("input", { bubbles: true }));
  buttonNamed(settings, "Revoke machine").click();
  await until(settings, () => !buttonNames(settings).includes("Revoke nas"));
  expect(revoked).toEqual([
    ["nas", { kind: "password", password: "correct horse" }],
  ]);
  expect(buttonNames(settings)).toContain("Revoke desk");
});

test("Add a passkey shows only while the server and this browser both do passkeys", async () => {
  const cases = [
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ] as const;
  for (const [offered, available, shown] of cases) {
    const { root } = workspace(() => [machine("m1")], {
      onSignOut: () => {},
      account: {
        ...relayAccount({ [PASSKEYS]: { body: { passkeys: [DESK] } } }),
        passkeyAvailable: available,
        methods: async () => ({ password: true, passkey: offered }),
      },
    });
    const settings = await openAccount(root, 1);
    // The methods land together with the passkey list.
    expect(buttonNames(settings).includes("Add a passkey")).toBe(shown);
    document.body.replaceChildren();
  }
});

test("Passkeys is hidden only when the server offers none and none are registered", async () => {
  const cases = [
    [false, [], false],
    [false, [DESK], true],
    [true, [], true],
  ] as const;
  for (const [offered, passkeys, shown] of cases) {
    const { root } = workspace(() => [machine("m1")], {
      onSignOut: () => {},
      account: {
        ...relayAccount({ [PASSKEYS]: { body: { passkeys } } }),
        methods: async () => ({ password: true, passkey: offered }),
      },
    });
    buttonNamed(root, "Settings").click();
    const settings = await dialog("Settings");
    openSettingsPage(settings, "Account");
    // Methods, passkeys and machines land together.
    await until(
      settings,
      () => !settings.textContent?.includes("Loading passkeys…"),
    );
    const heading = [...settings.querySelectorAll("h4")].find(
      (node) => node.textContent === "Passkeys",
    );
    if (heading === undefined) throw new Error("no Passkeys heading");
    expect(visible(heading)).toBe(shown);
    expect(shownText(settings).includes("These passkeys can sign in")).toBe(
      shown,
    );
    document.body.replaceChildren();
  }
});

/** The visible switch whose label reads `label`. */
function switchNamed(scope: ParentNode, label: string): HTMLButtonElement {
  const named = [...scope.querySelectorAll("label")].find(
    (node) => visible(node) && node.textContent === label,
  );
  const control = named && document.getElementById(named.htmlFor);
  if (
    !(control instanceof HTMLButtonElement) ||
    control.getAttribute("role") !== "switch"
  )
    throw new Error(`no ${label} switch`);
  return control;
}

const isOn = (control: Element): boolean =>
  control.getAttribute("aria-checked") === "true";

test("password sign-in turns off only from a passkey sign-in, with a passkey check", async () => {
  const password = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    account: {
      ...relayAccount({ [PASSKEYS]: { body: { passkeys: [DESK] } } }),
      method: "password",
    },
  });
  const fromPassword = await openAccount(password.root, 1);
  await until(fromPassword, () =>
    isOn(switchNamed(fromPassword, "Password sign-in")),
  );
  expect(switchNamed(fromPassword, "Password sign-in").disabled).toBe(true);
  document.body.replaceChildren();

  const set: [boolean, unknown][] = [];
  const passkey = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    account: {
      ...relayAccount({ [PASSKEYS]: { body: { passkeys: [DESK] } } }),
      setPasswordSignIn: async (enabled, check) => {
        set.push([enabled, check]);
        return enabled;
      },
    },
  });
  const fromPasskey = await openAccount(passkey.root, 1);
  const toggle = switchNamed(fromPasskey, "Password sign-in");
  await until(fromPasskey, () => isOn(toggle) && !toggle.disabled);
  toggle.click();
  await until(fromPasskey, () =>
    shownText(fromPasskey).includes("Password sign-in is off."),
  );
  expect(set).toEqual([[false, { kind: "passkey" }]]);
  expect(isOn(toggle)).toBe(false);
});

test("one account request at a time: while a revoke waits, every other account change is off", async () => {
  const answered = Promise.withResolvers<{ signedOut: boolean }>();
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    account: {
      ...relayAccount({ [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } } }),
      machines: async () => [
        { machineId: "nas", joinedAt: Date.UTC(2026, 8, 2), online: true },
      ],
      revokePasskey: () => answered.promise,
    },
  });
  const settings = await openAccount(root, 2);
  const others = [
    "Revoke passkey desk0001, this device's passkey",
    "Revoke nas",
    "Add a passkey",
    "Sign out everywhere, including this device",
  ];
  for (const name of others)
    expect(buttonNamed(settings, name).disabled).toBe(false);

  buttonNamed(settings, "Revoke passkey phone002").click();
  buttonNamed(settings, "Revoke passkey").click();
  flushSync();
  for (const name of others)
    expect(buttonNamed(settings, name).disabled).toBe(true);
  expect(switchNamed(settings, "Password sign-in").disabled).toBe(true);

  answered.resolve({ signedOut: false });
  await until(settings, () => passkeyRows(settings).length === 1);
  // Free again, but the last passkey's Revoke stays off.
  for (const name of others.slice(1))
    expect(buttonNamed(settings, name).disabled).toBe(false);
  expect(buttonNamed(settings, others[0] ?? "").disabled).toBe(true);
});

test("a revoke still running when Settings closes keeps its step: reopened, it still waits and reports when it settles", async () => {
  const log: string[] = [];
  const answered = Promise.withResolvers<{ signedOut: boolean }>();
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    account: {
      ...relayAccount(
        { [PASSKEYS]: { body: { passkeys: [PHONE, DESK] } } },
        log,
      ),
      revokePasskey: () => answered.promise,
    },
  });
  const first = await openAccount(root, 2);
  buttonNamed(first, "Revoke passkey phone002").click();
  buttonNamed(first, "Revoke passkey").click();
  buttonNamed(first, "Close settings").click();
  expect(openDialog("Settings")).toBeUndefined();

  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  // Settings opens at the list again.
  openSettingsPage(settings, "Account");
  // The step still waits, and the lists are not fetched again under it.
  expect(buttonNamed(settings, "Revoke passkey").disabled).toBe(true);
  expect(shownText(settings)).toContain("Waiting for passkey…");
  expect(passkeyRows(settings)).toHaveLength(2);
  expect(log).toEqual([PASSKEYS]);

  answered.resolve({ signedOut: false });
  await until(settings, () => passkeyRows(settings).length === 1);
  expect(shownText(settings)).toContain("Revoked passkey phone002.");
});

test("Keep me signed in in Settings shows this device's choice, saves a change and says what it does", async () => {
  const { root } = workspace(() => [machine("m1")], {
    onSignOut: () => {},
    signIn: new SignInPreferences(localStorage),
  });
  buttonNamed(root, "Settings").click();
  const settings = await dialog("Settings");
  openSettingsPage(settings, "Account");
  const keep = switchNamed(settings, "Keep me signed in");
  expect(isOn(keep)).toBe(true);

  keep.click();
  flushSync();
  expect(isOn(keep)).toBe(false);
  expect(new SignInPreferences(localStorage).keepSignedIn).toBe(false);
  expect(shownText(settings)).toContain(
    "Keep me signed in is off. This device forgot its sign-in; this tab stays signed in until you close it.",
  );
});
