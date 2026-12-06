import { SvelteMap } from "svelte/reactivity";
import {
  AccountError,
  type AccountFailure,
  type FreshCheck,
  type Passkey,
  type RelayMachine,
} from "../../../core/auth";
import type { ControlHandlers } from "../../handlers";

/** What a refused account request, or an unfinished passkey check, means here. */
const FAILURE_TEXT: Record<AccountFailure, string> = {
  "signed-out": "Your sign-in on this device has ended. Sign in again.",
  "passkey-check-incomplete":
    "The passkey check didn't finish. Nothing was changed.",
  "passkey-check-failed": "Passkey check failed. Nothing was changed.",
  "password-required": "This change needs your password. Nothing was changed.",
  "wrong-password": "Wrong password. Nothing was changed.",
  throttled: "Too many attempts. Nothing was changed.",
  "passkey-session-required":
    "Sign in with a passkey to turn password sign-in off.",
  "not-found": "That passkey was already revoked.",
  "last-passkey": "You can't remove your only passkey.",
  "credential-limit": "This server already has as many passkeys as it allows.",
};

/** Failures after which nothing changed, so the same step can be tried again. */
const RETRYABLE: Record<string, true> = {
  unknown: true,
  "passkey-check-failed": true,
  "passkey-check-incomplete": true,
  "password-required": true,
  "wrong-password": true,
  throttled: true,
};

/** What `error` means here, with a lockout's wait in seconds. */
function failureText(error: unknown, fallback: string): string {
  if (!(error instanceof AccountError)) return fallback;
  if (error.failure === "throttled" && error.retryAfterSec !== undefined)
    return `Too many attempts. Try again in ${error.retryAfterSec} s.`;
  return FAILURE_TEXT[error.failure];
}

/** A confirm step: Sign out, Add a passkey, Sign out everywhere, or a row's Revoke. */
export type StepKey =
  | "sign-out"
  | "add"
  | "everywhere"
  | `passkey:${string}`
  | `machine:${string}`;

/** A confirm step's state: folded away, asking, or waiting on the request. */
export type StepMode = "view" | "confirm" | "working";

/** What the section focuses: a step's opener or parts, or a list's heading. */
export type FocusTarget =
  | `${StepKey}/${"opener" | "cancel" | "go" | "password"}`
  | "passkeys"
  | "machines";

export function passkeyStep(id: string): StepKey {
  return `passkey:${id}`;
}

export function machineStep(machineId: string): StepKey {
  return `machine:${machineId}`;
}

/** How sentences name a passkey: passkeys have no names, so the start of its ID. */
export function passkeyLabel(passkey: Passkey): string {
  return `passkey ${passkey.id.slice(0, 8)}`;
}

/**
 * Settings > Account's state and requests, owned by `WorkspaceDialogs` so they
 * outlive the section: Settings mounts it only while open, and a request
 * still in flight when Settings closes keeps its step and reports when it
 * settles. The mounted section reads this and takes focus moves through
 * `attach`; with none mounted, focus moves are dropped.
 *
 * A fresh check is a passkey prompt after a passkey sign-in, the password
 * after a password sign-in. One account request runs at a time: the passkey
 * prompt of a second would cancel the first.
 */
export class AccountState {
  readonly #handlers: () => ControlHandlers;
  /** The mounted section's focus, if one is mounted. */
  #focus: ((target: FocusTarget) => void) | undefined;
  /** Bumped by each list request; an answer to an older one is dropped. */
  #loads = 0;
  /** Every step not folded away; absent means "view". */
  readonly #modes = new SvelteMap<StepKey, "confirm" | "working">();
  /** The password typed in an open step, after a password sign-in. */
  readonly #passwords = new SvelteMap<StepKey, string>();
  #busy = $state(false);
  #loading = $state(false);
  #passkeys = $state.raw<readonly Passkey[]>([]);
  #machines = $state.raw<readonly RelayMachine[]>([]);
  #passkeysStatus = $state("");
  #machinesStatus = $state("");
  #passwordStatus = $state("");
  #everywhereStatus = $state("");
  #retry = $state(false);
  #addShown = $state(false);
  #passwordShown = $state(false);
  #passkeysShown = $state(true);
  /** The relay's password sign-in setting, as last read or set. */
  #passwordOn = $state(true);
  /** What the Password sign-in switch shows: the change asked for, while it runs. */
  #passwordSwitch = $state(true);

  /** `handlers` returns this device's current handlers. */
  constructor(handlers: () => ControlHandlers) {
    this.#handlers = handlers;
  }

  /** An account request is in flight; every other account action waits. */
  get busy(): boolean {
    return this.#busy;
  }
  /** The lists are being fetched. */
  get loading(): boolean {
    return this.#loading;
  }
  get passkeys(): readonly Passkey[] {
    return this.#passkeys;
  }
  get machines(): readonly RelayMachine[] {
    return this.#machines;
  }
  get passkeysStatus(): string {
    return this.#passkeysStatus;
  }
  get machinesStatus(): string {
    return this.#machinesStatus;
  }
  get passwordStatus(): string {
    return this.#passwordStatus;
  }
  get everywhereStatus(): string {
    return this.#everywhereStatus;
  }
  /** A list failed to load: offer Try again. */
  get retry(): boolean {
    return this.#retry;
  }
  /** "Add a passkey": while the relay and this browser both do passkeys. */
  get addShown(): boolean {
    return this.#addShown;
  }
  /** "Password sign-in": while the relay offers passkeys too. */
  get passwordShown(): boolean {
    return this.#passwordShown;
  }
  /**
   * The Passkeys heading, copy, list and status: hidden when the server
   * offers no passkeys and none are registered, as there is nothing to do.
   */
  get passkeysShown(): boolean {
    return this.#passkeysShown;
  }
  get passwordSwitch(): boolean {
    return this.#passwordSwitch;
  }
  /** Only one passkey is left, which can't be revoked. */
  get only(): boolean {
    return this.#passkeys.length === 1;
  }
  /** Revoke only with no request in flight, and never the only passkey. */
  get passkeyRevokeDisabled(): boolean {
    return this.#busy || this.only;
  }
  /** Password sign-in turns off only from a passkey sign-in with a passkey. */
  get passwordSwitchDisabled(): boolean {
    return (
      this.#busy ||
      (this.#passwordOn && (this.asksPassword || this.#passkeys.length === 0))
    );
  }
  /** This device signed in with the password, so a change asks for it. */
  get asksPassword(): boolean {
    return this.#handlers().account?.method === "password";
  }
  /** How this device's fresh check goes, said at the end of a step's detail. */
  get askText(): string {
    return this.asksPassword
      ? "Enter your password to confirm."
      : "You'll be asked for a passkey first.";
  }

  mode(step: StepKey): StepMode {
    return this.#modes.get(step) ?? "view";
  }

  password(step: StepKey): string {
    return this.#passwords.get(step) ?? "";
  }

  setPassword(step: StepKey, value: string): void {
    if (this.mode(step) !== "view") this.#passwords.set(step, value);
  }

  /** The mounted section takes focus moves; call the returned function on unmount. */
  attach(focus: (target: FocusTarget) => void): () => void {
    this.#focus = focus;
    return () => {
      if (this.#focus === focus) this.#focus = undefined;
    };
  }

  /**
   * Settings opened: fresh lists, and nothing half-done or reported from last
   * time. A request still in flight keeps its step and reports when it settles.
   */
  opened(): void {
    if (this.#busy) return;
    this.#fold();
    this.#passkeysStatus = "";
    this.#machinesStatus = "";
    this.#passwordStatus = "";
    this.#everywhereStatus = "";
    void this.load();
  }

  /** Open `step`, folding away any other step still asking. */
  open(step: StepKey): void {
    this.#fold();
    this.#setMode(step, "confirm");
    // The safe choice takes focus, so a stray Enter confirms nothing.
    this.#focus?.(`${step}/cancel`);
  }

  /** Fold `step` back to its opener (Cancel, or Escape while it asks). */
  cancel(step: StepKey): void {
    this.#setMode(step, "view");
    this.#focus?.(`${step}/opener`);
  }

  /** Fetch the sign-in methods, the passkeys and the machines, saying so while they load. */
  async load(): Promise<void> {
    const account = this.#handlers().account;
    if (account === undefined) return;
    this.#loads += 1;
    const load = this.#loads;
    this.#retry = false;
    this.#loading = true;
    this.#passkeysStatus = "Loading passkeys…";
    this.#machinesStatus = "Loading machines…";
    const [methods, passkeys, machines] = await Promise.allSettled([
      account.methods(),
      account.passkeys(),
      account.machines(),
    ]);
    if (load !== this.#loads) return;
    this.#loading = false;
    for (const answer of [methods, passkeys, machines])
      if (
        answer.status === "rejected" &&
        answer.reason instanceof AccountError &&
        answer.reason.failure === "signed-out"
      ) {
        // The relay refuses this token now: drop it and return to sign-in.
        this.#handlers().onSignOut?.(FAILURE_TEXT["signed-out"]);
        return;
      }
    if (passkeys.status === "fulfilled") {
      this.#setPasskeys(passkeys.value);
      this.#passkeysStatus = "";
    } else {
      this.#passkeysStatus = "Couldn't load your passkeys.";
      this.#retry = true;
    }
    if (machines.status === "fulfilled") {
      this.#setMachines(machines.value);
      this.#machinesStatus = "";
    } else {
      this.#machinesStatus = "Couldn't load the machines.";
      this.#retry = true;
    }
    const offersPasskeys =
      methods.status === "fulfilled" && methods.value.passkey;
    this.#addShown = offersPasskeys && account.passkeyAvailable;
    // Without passkeys the password is the only sign-in, so it stays on.
    this.#passwordShown = offersPasskeys;
    this.#passkeysShown = !(
      methods.status === "fulfilled" &&
      !methods.value.passkey &&
      passkeys.status === "fulfilled" &&
      passkeys.value.length === 0
    );
    if (methods.status === "fulfilled")
      this.#passwordOn = methods.value.password;
    this.#passwordSwitch = this.#passwordOn;
  }

  async revokePasskey(passkey: Passkey): Promise<void> {
    const step = passkeyStep(passkey.id);
    const account = this.#handlers().account;
    const check = this.#begin(step);
    if (account === undefined || check === undefined) return;
    this.#passkeysStatus = this.#waitText();
    let failure: AccountFailure | "unknown" | undefined;
    try {
      const { signedOut } = await account.revokePasskey(passkey.id, check);
      if (signedOut) {
        // It was this device's own passkey: the relay ended this sign-in too.
        this.#handlers().onSignOut?.(
          "This device's passkey was revoked, so this device is signed out.",
        );
        return;
      }
      this.#passkeysStatus = `Revoked ${passkeyLabel(passkey)}.`;
    } catch (error) {
      failure = error instanceof AccountError ? error.failure : "unknown";
      if (failure === "signed-out") {
        this.#busy = false;
        this.#handlers().onSignOut?.(FAILURE_TEXT["signed-out"]);
        return;
      }
      this.#passkeysStatus = failureText(
        error,
        "Couldn't revoke the passkey. Try again.",
      );
    } finally {
      this.#busy = false;
    }
    if (failure !== undefined && RETRYABLE[failure]) {
      this.#askAgain(step);
      return;
    }
    this.#setMode(step, "view");
    if (failure === undefined || failure === "not-found")
      // Gone from the relay, so gone from the list.
      this.#setPasskeys(
        this.#passkeys.filter((other) => other.id !== passkey.id),
      );
    // The list was out of date: the relay has only this one left.
    else if (failure === "last-passkey") this.#setPasskeys([passkey]);
    // Keep keyboard focus inside the section once the row has gone.
    const stays =
      this.#passkeys.some((other) => other.id === passkey.id) &&
      !this.passkeyRevokeDisabled;
    this.#focus?.(stays ? `${step}/opener` : "passkeys");
  }

  async revokeMachine(machine: RelayMachine): Promise<void> {
    const { machineId } = machine;
    const step = machineStep(machineId);
    const account = this.#handlers().account;
    const check = this.#begin(step);
    if (account === undefined || check === undefined) return;
    this.#machinesStatus = this.#waitText();
    let failure: AccountFailure | "unknown" | undefined;
    try {
      await account.revokeMachine(machineId, check);
      this.#machinesStatus = `Revoked ${machineId}.`;
    } catch (error) {
      failure = error instanceof AccountError ? error.failure : "unknown";
      if (failure === "signed-out") {
        this.#busy = false;
        this.#handlers().onSignOut?.(FAILURE_TEXT["signed-out"]);
        return;
      }
      this.#machinesStatus =
        failure === "not-found"
          ? `${machineId} was already revoked.`
          : failureText(error, "Couldn't revoke the machine. Try again.");
    } finally {
      this.#busy = false;
    }
    if (failure !== undefined && RETRYABLE[failure]) {
      this.#askAgain(step);
      return;
    }
    this.#setMode(step, "view");
    if (failure === undefined || failure === "not-found")
      this.#setMachines(
        this.#machines.filter((other) => other.machineId !== machineId),
      );
    this.#focus?.("machines");
  }

  async addPasskey(): Promise<void> {
    const account = this.#handlers().account;
    const check = this.#begin("add");
    if (account === undefined || check === undefined) return;
    this.#passkeysStatus = this.#waitText();
    let failure: AccountFailure | "unknown" | undefined;
    try {
      const { verified } = await account.addPasskey(check);
      if (!verified) failure = "unknown";
      this.#passkeysStatus = verified
        ? "Passkey added."
        : "Couldn't add the passkey. Try again.";
    } catch (error) {
      failure = error instanceof AccountError ? error.failure : "unknown";
      if (failure === "signed-out") {
        this.#busy = false;
        this.#handlers().onSignOut?.(FAILURE_TEXT["signed-out"]);
        return;
      }
      this.#passkeysStatus = failureText(
        error,
        "Couldn't add the passkey. Try again.",
      );
    } finally {
      this.#busy = false;
    }
    if (failure !== undefined && RETRYABLE[failure]) {
      this.#askAgain("add");
      return;
    }
    this.#setMode("add", "view");
    this.#focus?.("add/opener");
    // The new passkey joins the list.
    if (failure === undefined) void this.load();
  }

  /**
   * Turn password sign-in on or off from its switch. Only a passkey sign-in
   * reaches this with the switch enabled, so the fresh check is a passkey.
   */
  async setPasswordSignIn(on: boolean): Promise<void> {
    const account = this.#handlers().account;
    if (account === undefined || this.#busy) {
      this.#passwordSwitch = this.#passwordOn;
      return;
    }
    this.#passwordSwitch = on;
    this.#busy = true;
    this.#passwordStatus = this.#waitText();
    try {
      this.#passwordOn = await account.setPasswordSignIn(on, {
        kind: "passkey",
      });
      this.#passwordStatus = this.#passwordOn
        ? "Password sign-in is on."
        : "Password sign-in is off. Devices signed in with the password are signed out.";
    } catch (error) {
      if (error instanceof AccountError && error.failure === "signed-out") {
        this.#busy = false;
        this.#handlers().onSignOut?.(FAILURE_TEXT["signed-out"]);
        return;
      }
      this.#passwordStatus = failureText(
        error,
        "Couldn't change password sign-in. Try again.",
      );
    } finally {
      this.#busy = false;
    }
    this.#passwordSwitch = this.#passwordOn;
  }

  async signOutEverywhere(): Promise<void> {
    const account = this.#handlers().account;
    const check = this.#begin("everywhere");
    if (account === undefined || check === undefined) return;
    this.#everywhereStatus = this.#waitText();
    try {
      await account.signOutEverywhere(check);
    } catch (error) {
      this.#busy = false;
      if (error instanceof AccountError && error.failure === "signed-out") {
        // Already ended elsewhere: drop the stale token and return to sign-in.
        this.#handlers().onSignOut?.(FAILURE_TEXT["signed-out"]);
        return;
      }
      this.#everywhereStatus = failureText(
        error,
        "Couldn't sign out everywhere. Try again.",
      );
      this.#askAgain("everywhere");
      return;
    }
    this.#busy = false;
    this.#handlers().onSignOut?.(
      "Signed out everywhere, including this device.",
    );
  }

  /** What the status says while the fresh check runs. */
  #waitText(): string {
    return this.asksPassword
      ? "Checking your password…"
      : "Waiting for passkey…";
  }

  #setMode(step: StepKey, mode: StepMode): void {
    if (mode !== "view") {
      this.#modes.set(step, mode);
      return;
    }
    this.#modes.delete(step);
    this.#passwords.delete(step);
  }

  /** Fold every step still asking back to rest. */
  #fold(): void {
    for (const [step, mode] of [...this.#modes])
      if (mode === "confirm") this.#setMode(step, "view");
  }

  /** Show `passkeys`; the steps of rows that went fold away with them. */
  #setPasskeys(passkeys: readonly Passkey[]): void {
    this.#passkeys = passkeys;
    this.#forgetSteps(
      "passkey:",
      new Set(passkeys.map((p) => passkeyStep(p.id))),
    );
  }

  /** Show `machines`, saying so when none are left. */
  #setMachines(machines: readonly RelayMachine[]): void {
    this.#machines = machines;
    this.#forgetSteps(
      "machine:",
      new Set(machines.map((m) => machineStep(m.machineId))),
    );
    if (machines.length === 0)
      this.#machinesStatus = "No machines have joined this server.";
  }

  /** Fold the asking steps of rows under `prefix` that are no longer listed. */
  #forgetSteps(prefix: "passkey:" | "machine:", listed: Set<StepKey>): void {
    for (const [step, mode] of [...this.#modes])
      if (step.startsWith(prefix) && !listed.has(step) && mode === "confirm")
        this.#setMode(step, "view");
  }

  /**
   * The fresh check `step` carries: the password typed there after a password
   * sign-in, else a passkey prompt. None yet while the password is empty.
   */
  #check(step: StepKey): FreshCheck | undefined {
    if (!this.asksPassword) return { kind: "passkey" };
    const password = this.password(step);
    if (password.length === 0) {
      this.#focus?.(`${step}/password`);
      return undefined;
    }
    return { kind: "password", password };
  }

  /** Start an account request from `step`: its fresh check, or undefined to wait. */
  #begin(step: StepKey): FreshCheck | undefined {
    if (
      this.#handlers().account === undefined ||
      this.mode(step) !== "confirm" ||
      this.#busy
    )
      return undefined;
    const check = this.#check(step);
    if (check === undefined) return undefined;
    this.#busy = true;
    this.#setMode(step, "working");
    return check;
  }

  /** A request from `step` failed with nothing changed: ask again. */
  #askAgain(step: StepKey): void {
    this.#setMode(step, "confirm");
    this.#focus?.(this.asksPassword ? `${step}/password` : `${step}/go`);
  }
}
