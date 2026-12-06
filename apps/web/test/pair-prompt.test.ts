import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { hostCommitment, newIdentity, pairingSas } from "@omp-remote/crypto";
import {
  PairCancelRequest,
  PairClaimRequest,
  PairConfirmRequest,
} from "@omp-remote/protocol";
import { flushSync, mount, tick, unmount } from "svelte";
import {
  type SessionHistory,
  installSessionHistory,
} from "../src/core/history-nav";
import {
  cancelPairing,
  claimPairing,
  confirmPairing,
  takePairLinkCode,
  watchPairLinks,
} from "../src/core/pair";
import { pairedMachineIds, savePairing } from "../src/core/pairing-browser";
import type { MachineNode } from "../src/core/session-tree";
import PairDialog from "../src/ui/dialogs/PairDialog.svelte";
import { PairPrompt } from "../src/ui/dialogs/pair-dialog.svelte";
import type { ControlHandlers } from "../src/ui/handlers";
import { unregisterDom } from "./fixtures/dom";
import { FakeHistory, pressBack } from "./fixtures/fake-history";
import { renderTree, unmountApps } from "./fixtures/workspace";

// Register a DOM only for this file and tear it down after, so happy-dom's
// globals never leak into the other suites.
beforeAll(() => GlobalRegistrator.register({ url: "https://relay.test/" }));
afterAll(unregisterDom);

/** Undoes what a test mounted. */
const teardowns: (() => void)[] = [];
afterEach(() => {
  unmountApps();
  for (const teardown of teardowns.splice(0)) teardown();
  flushSync();
  document.body.replaceChildren();
});

const CODE = "ABCD-2345-EFGH";

/** How the relay answers `/pair/claim`, given the claim the phone posted. */
type ClaimAnswer = (claim: PairClaimRequest) => Promise<Response>;

/**
 * The host `desk` answering with its key and a MAC under `CODE`, through a
 * current server (`confirm`), or `extra` instead: `{}` for a server older
 * than the confirmation, `hostOutdated` for a host older than it.
 */
async function hostAnswers(
  extra: Record<string, unknown> = { confirm: true },
): Promise<{
  answer: ClaimAnswer;
  hostPub: string;
}> {
  const host = await newIdentity();
  const answer: ClaimAnswer = async () => {
    const { mac: hostMac } = await hostCommitment(CODE, "desk", host.publicKey);
    return Response.json({
      machineId: "desk",
      hostPub: host.publicKey,
      hostMac,
      ...extra,
    });
  };
  return { answer, hostPub: host.publicKey };
}

/** The session history main.ts installs, over a fake browser history. */
function sessionHistory(): { history: FakeHistory; nav: SessionHistory } {
  const history = new FakeHistory();
  const nav = installSessionHistory({
    history,
    select: () => {},
    onPopState: (handler) => history.onPop(handler),
  });
  return { history, nav };
}

/**
 * A browser with no pairings, a relay answering `/pair/claim` with `answer`
 * and `/pair/confirm` with `confirmStatus`, and the prompt over them, as main
 * wires it: confirming and cancelling post to the relay, trusting saves the
 * host key, the open dialog holds a history entry, and the dialog is mounted
 * once.
 */
function setup(
  answer: ClaimAnswer,
  { history, nav } = sessionHistory(),
  confirmStatus = 204,
): {
  prompt: PairPrompt;
  claims: PairClaimRequest[];
  confirms: PairConfirmRequest[];
  cancels: PairCancelRequest[];
  /** Resolves once the phone posts its first `/pair/cancel`. */
  cancelled: Promise<void>;
  paired: () => string[];
  history: FakeHistory;
} {
  const blob = new Map<string, string>();
  const getItem = (key: string): string | null => blob.get(key) ?? null;
  const setItem = (key: string, value: string): void => {
    blob.set(key, value);
  };
  const claims: PairClaimRequest[] = [];
  const confirms: PairConfirmRequest[] = [];
  const cancels: PairCancelRequest[] = [];
  const cancelled = Promise.withResolvers<void>();
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body: unknown = JSON.parse(String(init?.body));
    if (path === "/pair/confirm") {
      confirms.push(PairConfirmRequest.parse(body));
      return new Response(null, { status: confirmStatus });
    }
    if (path === "/pair/cancel") {
      cancels.push(PairCancelRequest.parse(body));
      cancelled.resolve();
      return new Response(null, { status: 204 });
    }
    expect(path).toBe("/pair/claim");
    const claim = PairClaimRequest.parse(body);
    claims.push(claim);
    return answer(claim);
  };
  // Only the call signature is used; `preconnect` is irrelevant here.
  const relay = fetch as unknown as typeof globalThis.fetch;
  const server = { baseUrl: "https://relay.test", fetch: relay };
  const prompt = new PairPrompt({
    claim: (code) =>
      claimPairing({ ...server, token: "sess.tok", getItem, setItem }, code),
    confirm: (pairAnswer) =>
      confirmPairing({ ...server, token: "sess.tok" }, pairAnswer),
    cancel: (pairAnswer) => cancelPairing(server, pairAnswer),
    trust: async ({ machineId, hostPub }) =>
      savePairing(getItem, setItem, machineId, hostPub),
    onOverlay: (close) => nav.overlay(close),
  });
  const instance = mount(PairDialog, {
    target: document.body,
    props: { prompt },
  });
  // Settled, as at boot: main mounts it long before the workspace draws.
  flushSync();
  teardowns.push(() => {
    prompt.dialog.close();
    void unmount(instance);
  });
  return {
    prompt,
    claims,
    confirms,
    cancels,
    cancelled: cancelled.promise,
    paired: () => pairedMachineIds(getItem),
    history,
  };
}

/**
 * Lets a first open mount the dialog. Hardpoint mounts a Dialog's layers on
 * its first open and opens them one update later (mountOnFirstOpen).
 */
async function dialogOpened(): Promise<void> {
  await tick();
  await tick();
  flushSync();
}

/**
 * The open dialogs, oldest first. Hardpoint dialogs portal to the body and
 * exist only while open.
 */
function dialogs(): HTMLElement[] {
  flushSync();
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
}

/** The newest open dialog: the prompt. */
function top(): HTMLElement | undefined {
  return dialogs().at(-1);
}

/** A dialog's accessible name. */
function titleOf(dialog: HTMLElement | undefined): string {
  const id = dialog?.getAttribute("aria-labelledby") ?? "";
  return document.getElementById(id)?.textContent ?? "";
}

/** The prompt's question, as its accessible name reads. */
function title(): string {
  return titleOf(top());
}

/** What the prompt shows. */
function shown(): string {
  return top()?.textContent ?? "";
}

/** A control's accessible name. */
function nameOf(node: Element | null): string {
  return node?.getAttribute("aria-label") ?? node?.textContent?.trim() ?? "";
}

function buttonNamed(scope: ParentNode, name: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll("button")].find(
    (node) => node.closest("[hidden]") === null && nameOf(node) === name,
  );
  if (!match) throw new Error(`no visible ${name} button`);
  return match;
}

/** Press the prompt's button labelled `name`. */
function press(name: string): void {
  const dialog = top();
  if (!dialog) throw new Error("no open dialog");
  buttonNamed(dialog, name).click();
  flushSync();
}

/** Resolves once `holds()`, checked again after every change in the body. */
function until(holds: () => boolean): Promise<void> {
  const reached = Promise.withResolvers<void>();
  const observer = new MutationObserver(() => {
    if (!holds()) return;
    observer.disconnect();
    reached.resolve();
  });
  observer.observe(document.body, {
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

test("opening a pairing link claims nothing until Pair is pressed", async () => {
  const { answer } = await hostAnswers();
  const { prompt, claims } = setup(answer);
  history.pushState(null, "", `https://relay.test/#pair=${CODE}`);
  const code = takePairLinkCode(location, history);
  if (code === undefined) throw new Error("no code");
  const done = prompt.pair(code, "link");
  await dialogOpened();
  expect(dialogs()).toHaveLength(1);
  expect(title()).toBe("Pair a new machine from this link?");
  expect(claims).toEqual([]);

  press("Pair");
  await until(() => title() === "Compare verification codes");
  expect(claims.length).toBe(1);
  press("Cancel");
  expect(await done).toBeUndefined();
});

test("Cancel on a link claims nothing and stores nothing", async () => {
  const { answer } = await hostAnswers();
  const { prompt, claims, paired } = setup(answer);
  const done = prompt.pair(CODE, "link");
  await dialogOpened();
  press("Cancel");
  expect(await done).toBeUndefined();
  expect(dialogs()).toEqual([]);
  expect(claims).toEqual([]);
  expect(paired()).toEqual([]);
});

test("the SAS step names the machine and its code; Cancel there stores no pairing and withdraws the claim", async () => {
  const { answer, hostPub } = await hostAnswers();
  const { prompt, claims, confirms, cancels, paired } = setup(answer);
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Compare verification codes");

  const phonePub = claims[0]?.phonePub;
  if (phonePub === undefined) throw new Error("claim was never posted");
  const sas = await pairingSas(CODE, "desk", hostPub, phonePub);
  expect(shown()).toContain("desk");
  expect(shown()).toContain(sas);
  // Checked and shown, but not trusted yet, and the host not told anything.
  expect(paired()).toEqual([]);
  expect(confirms).toEqual([]);

  press("Cancel");
  expect(await done).toBeUndefined();
  expect(dialogs()).toEqual([]);
  expect(paired()).toEqual([]);
  // The host stops waiting; the server never issues the machine a token.
  expect(cancels).toEqual([{ rendezvousId: claims[0]?.rendezvousId ?? "" }]);
  expect(confirms).toEqual([]);
});

test("Codes match confirms to the host, then stores the pairing", async () => {
  const { answer } = await hostAnswers();
  const { prompt, claims, confirms, cancels, paired, history } = setup(answer);
  const done = prompt.pair(CODE, "link");
  await dialogOpened();
  press("Pair");
  await until(() => title() === "Compare verification codes");
  // Every step shows in the one dialog, on one history entry.
  expect(history.position()).toBe(1);
  press("Codes match");
  expect(await done).toBe("desk");
  expect(confirms).toEqual([
    {
      rendezvousId: claims[0]?.rendezvousId ?? "",
      confirmMac: expect.any(String),
    },
  ]);
  expect(cancels).toEqual([]);
  expect(dialogs()).toEqual([]);
  expect(paired()).toEqual(["desk"]);
  history.flush();
  expect(history.position()).toBe(0);
});

test("a confirmation the computer no longer waits for stores nothing and says to start again there", async () => {
  const { answer } = await hostAnswers();
  const { prompt, confirms, paired } = setup(answer, sessionHistory(), 404);
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Compare verification codes");
  press("Codes match");
  await until(() => title() === "Couldn't pair");
  expect(shown()).toContain(
    "The computer stopped waiting, so nothing was paired. Start pairing again on the computer.",
  );
  expect(confirms).toHaveLength(1);
  expect(paired()).toEqual([]);
  press("Close");
  expect(await done).toBeUndefined();
});

test("an older host shows its code only after the phone confirms, so the step asks to Confirm and says so", async () => {
  const { answer } = await hostAnswers({ confirm: true, hostOutdated: true });
  const { prompt, confirms, paired } = setup(answer);
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Confirm pairing");
  expect(shown()).toContain(
    "desk runs an older omp-remote, so it shows its code only after you confirm.",
  );
  expect(nameOf(document.activeElement)).toBe("Confirm");
  press("Confirm");
  expect(await done).toBe("desk");
  expect(confirms).toHaveLength(1);
  expect(paired()).toEqual(["desk"]);
});

test("through a server older than the confirmation, Codes match stores the pairing and sends nothing", async () => {
  const { answer } = await hostAnswers({});
  const { prompt, confirms, paired } = setup(answer);
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Compare verification codes");
  press("Codes match");
  expect(await done).toBe("desk");
  expect(confirms).toEqual([]);
  expect(paired()).toEqual(["desk"]);
});

test("a claim that lands after Cancel is withdrawn, so its host stops waiting", async () => {
  const { answer } = await hostAnswers();
  const landed = Promise.withResolvers<void>();
  const { prompt, claims, cancels, cancelled, paired } = setup(
    async (claim) => {
      await landed.promise;
      return answer(claim);
    },
  );
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Pairing…");
  press("Cancel");
  expect(await done).toBeUndefined();
  expect(cancels).toEqual([]);
  landed.resolve();
  await cancelled;
  expect(cancels).toEqual([{ rendezvousId: claims[0]?.rendezvousId ?? "" }]);
  expect(paired()).toEqual([]);
});

test("a machine the server already has is refused with how to join under another name", async () => {
  const { prompt, paired } = setup(async () =>
    Response.json(
      { error: "machine-exists", machineId: "desk" },
      { status: 409 },
    ),
  );
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Couldn't pair");
  expect(shown()).toContain(
    "A machine named desk is already on this server. If it is the same computer, revoke it in Settings under Account, then pair again. Otherwise run omp-remote join on that computer with a different --name.",
  );
  press("Close");
  expect(await done).toBeUndefined();
  expect(paired()).toEqual([]);
});

test("an expired or unknown code says so instead of a generic failure", async () => {
  const { prompt, paired } = setup(
    async () => new Response("not found", { status: 404 }),
  );
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Couldn't pair");
  expect(shown()).toContain("isn't valid or has expired");
  press("Close");
  expect(await done).toBeUndefined();
  expect(paired()).toEqual([]);
});

test("a host MAC made under another code fails and stores nothing", async () => {
  const host = await newIdentity();
  const { prompt, paired } = setup(async () => {
    const { mac: hostMac } = await hostCommitment(
      "0R2S-4T6V-8W0X",
      "desk",
      host.publicKey,
    );
    return Response.json({
      machineId: "desk",
      hostPub: host.publicKey,
      hostMac,
    });
  });
  const done = prompt.pair(CODE, "typed");
  await until(() => title() === "Couldn't pair");
  expect(shown()).toContain("Pairing failed. Check the code and try again.");
  press("Close");
  expect(await done).toBeUndefined();
  expect(paired()).toEqual([]);
});

test("a pairing link opened while the app is open comes off the address and asks first", async () => {
  const { answer } = await hostAnswers();
  const { prompt, claims } = setup(answer);
  const opened: Promise<string | undefined>[] = [];
  watchPairLinks(window, location, history, (code) => {
    opened.push(prompt.pair(code, "link"));
  });
  history.pushState(null, "", "https://relay.test/app");
  history.pushState(null, "", `https://relay.test/app#pair=${CODE}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  await dialogOpened();

  expect(location.href).toBe("https://relay.test/app");
  expect(opened.length).toBe(1);
  expect(title()).toBe("Pair a new machine from this link?");
  expect(claims).toEqual([]);

  // Any other fragment change is not a pairing link.
  history.pushState(null, "", "https://relay.test/app#settings");
  window.dispatchEvent(new HashChangeEvent("hashchange"));
  expect(opened.length).toBe(1);

  press("Cancel");
  expect(await opened[0]).toBeUndefined();
});

test("back closes the prompt as Cancel does: on a link nothing is claimed, at the codes nothing is stored", async () => {
  const { answer } = await hostAnswers();
  const { prompt, claims, paired, history } = setup(answer);
  const linked = prompt.pair(CODE, "link");
  expect(history.position()).toBe(1);
  pressBack(history);
  expect(await linked).toBeUndefined();
  expect(dialogs()).toEqual([]);
  expect(claims).toEqual([]);
  expect(history.position()).toBe(0);

  const typed = prompt.pair(CODE, "typed");
  await until(() => title() === "Compare verification codes");
  pressBack(history);
  expect(await typed).toBeUndefined();
  expect(dialogs()).toEqual([]);
  expect(paired()).toEqual([]);
  expect(history.position()).toBe(0);
});

test("each step's leading button takes focus", async () => {
  const { answer } = await hostAnswers();
  const { prompt } = setup(answer);
  const done = prompt.pair(CODE, "link");
  // Focus lands once the dialog has mounted its content.
  await until(() => nameOf(document.activeElement) === "Pair");
  expect(nameOf(document.activeElement)).toBe("Pair");
  press("Pair");
  await until(() => title() === "Compare verification codes");
  expect(nameOf(document.activeElement)).toBe("Codes match");
  press("Codes match");
  expect(await done).toBe("desk");
});

test("pairing from Settings opens over it, takes focus, and closing it leaves Settings as it was", async () => {
  const { answer } = await hostAnswers();
  const session = sessionHistory();
  // As main.ts does: the prompt mounts once at boot, before the workspace
  // draws its dialogs.
  const { prompt } = setup(answer, session);
  const { nav, history } = session;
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
  };
  const root = document.createElement("div");
  document.body.append(root);
  const desk: MachineNode = { machineId: "m1", label: "m1", projects: [] };
  renderTree(root, [desk], handlers);
  buttonNamed(root, "Settings").click();
  await dialogOpened();
  const [settings] = dialogs();
  if (!settings) throw new Error("Settings did not open");
  expect(titleOf(settings)).toBe("Settings");
  // Where the user was in Settings when they paired.
  const opener = buttonNamed(settings, "Machines");
  opener.focus();

  const done = prompt.pair(CODE, "typed");
  await until(() =>
    dialogs().some((node) => titleOf(node) === "Compare verification codes"),
  );
  expect(dialogs()).toHaveLength(2);
  const [under, over] = dialogs();
  if (!under || !over) throw new Error("expected two open dialogs");
  expect(titleOf(under)).toBe("Settings");
  expect(titleOf(over)).toBe("Compare verification codes");
  // Both dialogs sit on one layer, so the later in the document paints on top.
  expect(
    under.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(over.contains(document.activeElement)).toBe(true);
  expect(nameOf(document.activeElement)).toBe("Codes match");
  expect(history.position()).toBe(2);

  // Escape closes the newer dialog only, as Cancel.
  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  flushSync();
  history.flush();
  expect(await done).toBeUndefined();
  expect(dialogs().map(titleOf)).toEqual(["Settings"]);
  expect(history.position()).toBe(1);
  expect(document.activeElement).toBe(opener);
});
