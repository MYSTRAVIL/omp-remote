import {
  type ClaimedPairing,
  MachineExistsError,
  type PairAnswer,
} from "../../core/pair";
import { DialogState, type OverlayOpener } from "./dialog-state.svelte";

/** Where a code came from: a link's is claimed only once the user says Pair. */
export type PairSource = "link" | "typed";

export interface PairPromptDeps {
  /** Claim the pairing and check the host's proof; trusts nothing. */
  claim(code: string): Promise<ClaimedPairing>;
  /**
   * Tell the host the codes match. The server issues the machine's token and
   * the host trusts this phone only now.
   */
  confirm(answer: PairAnswer): Promise<void>;
  /** Withdraw the pairing so the host stops waiting; best effort, never rejects. */
  cancel(answer: PairAnswer): Promise<void>;
  /** Trust the machine (save its host key) and bring it into the workspace. */
  trust(claimed: ClaimedPairing): Promise<void>;
  /** Gives the open dialog its history entry, so back closes it. */
  onOverlay: OverlayOpener;
}

/** Which button ended a step; any other way the dialog closes is Cancel. */
type Answer = "pair" | "match" | "confirm" | "cancel";

/** What the dialog shows at one step of pairing. */
export interface PairStep {
  title: string;
  copy: string;
  /** The code to compare with the host's. */
  sas?: string;
  /** The button that goes on; none while waiting or after a failure. */
  go?: "pair" | "match" | "confirm";
  /** How the step ends: Cancel by default, Close after a failure, nothing while saving. */
  end?: "cancel" | "close" | "none";
}

/** Which request failed: the claim, or the confirmation after Codes match. */
type FailedStep = "claim" | "confirm";

/** The status a failed request carries (`pairing claim failed: 404`). */
function requestStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const status = /^pairing (?:claim|confirm) failed: (\d{3})$/.exec(
    error.message,
  )?.[1];
  return status === undefined ? undefined : Number(status);
}

/** What a failed claim or confirmation tells the user. */
function failureText(error: unknown, step: FailedStep): string {
  if (error instanceof MachineExistsError)
    return `A machine named ${error.machineId} is already on this server. If it is the same computer, revoke it in Settings under Account, then pair again. Otherwise run omp-remote join on that computer with a different --name.`;
  const status = requestStatus(error);
  if (status === 404 || status === 410)
    return step === "claim"
      ? "That code isn't valid or has expired. Get a new one on the computer and try again."
      : "The computer stopped waiting, so nothing was paired. Start pairing again on the computer.";
  if (status === 429) return "Too many tries. Wait a minute, then try again.";
  if (status === 401 || status === 403)
    return "Your sign-in no longer works here. Sign in again, then pair.";
  if (error instanceof TypeError)
    return "Couldn't reach the server. Check the connection and try again.";
  return step === "claim"
    ? "Pairing failed. Check the code and try again."
    : "Pairing failed, so nothing was paired. Start pairing again on the computer.";
}

/**
 * The step that asks the user to compare the codes. A host older than the
 * confirmation shows its code only once the phone confirms, so the user can
 * only confirm that they started the pairing there.
 */
function compareStep({ machineId, sas, answer }: ClaimedPairing): PairStep {
  return answer?.hostOutdated === true
    ? {
        title: "Confirm pairing",
        copy: `${machineId} runs an older omp-remote, so it shows its code only after you confirm. Confirm only if you just started pairing there. If it then shows a different code, revoke ${machineId} in Settings under Account.`,
        sas,
        go: "confirm",
      }
    : {
        title: "Compare verification codes",
        copy: `${machineId} shows a verification code where you ran omp-remote. Pair only if it matches this one.`,
        sas,
        go: "match",
      };
}

/**
 * The one way a code becomes a paired machine, typed or from a link; it runs
 * the steps `PairDialog` shows. A link's code is claimed only after the user
 * presses Pair, so opening a link someone sent sends nothing. The claim's
 * host proof is checked, then the user compares the codes. Only Codes match
 * confirms the pairing to the host, which until then has trusted nothing and
 * holds no token, and only then is the machine trusted here. Cancel at any
 * step (Close, Escape or back too), or a failure, stores no pairing and
 * withdraws the claim, so the host stops waiting.
 */
export class PairPrompt {
  /** Open while a pairing runs; back closes it as Cancel does. */
  readonly dialog: DialogState;
  #step = $state.raw<PairStep>({ title: "", copy: "" });
  #run = $state(0);
  readonly #deps: PairPromptDeps;
  #answer = Promise.withResolvers<Answer>();
  #busy = false;

  constructor(deps: PairPromptDeps) {
    this.#deps = deps;
    // Every way the dialog closes but the flow's own is Cancel. The flow
    // closes it only once it is done, so that resolves nothing it awaits.
    this.dialog = new DialogState(deps.onOverlay, () =>
      this.#answer.resolve("cancel"),
    );
  }

  /** The step the dialog shows. */
  get step(): PairStep {
    return this.#step;
  }

  /** Counts pairings: each one draws a fresh dialog. */
  get run(): number {
    return this.#run;
  }

  /** The step's go button (Pair, Codes match, Confirm) was pressed. */
  go(): void {
    const go = this.#step.go;
    if (go !== undefined) this.#answer.resolve(go);
  }

  /**
   * Take `code` through pairing, asking first when it came from a link. The
   * paired machine's ID, or undefined when cancelled or failed. A code that
   * arrives while another is being paired is dropped.
   */
  async pair(code: string, source: PairSource): Promise<string | undefined> {
    if (this.#busy) return undefined;
    this.#busy = true;
    this.#run += 1;
    try {
      return await this.#pair(code, source);
    } finally {
      this.#busy = false;
      this.dialog.close();
    }
  }

  async #pair(code: string, source: PairSource): Promise<string | undefined> {
    if (source === "link") {
      const answer = await this.#show({
        title: "Pair a new machine from this link?",
        copy: "Only pair from a link you just made on your own computer. You'll compare a code with that computer next.",
        go: "pair",
      });
      if (answer === "cancel") return undefined;
    }
    // Cancel while the claim is out withdraws whatever it brings back.
    const cancelled = this.#show({
      title: "Pairing…",
      copy: "Checking the code with your machine.",
    });
    const claiming = this.#deps.claim(code).then(
      (claimed) => ({ claimed }),
      (error: unknown) => ({ error }),
    );
    const outcome = await Promise.race([claiming, cancelled]);
    if (typeof outcome === "string") {
      void claiming.then((late) => {
        if ("claimed" in late) this.#withdraw(late.claimed);
      });
      return undefined;
    }
    if ("error" in outcome) {
      await this.#show({
        title: "Couldn't pair",
        copy: failureText(outcome.error, "claim"),
        end: "close",
      });
      return undefined;
    }
    const { claimed } = outcome;
    if ((await this.#show(compareStep(claimed))) === "cancel") {
      this.#withdraw(claimed);
      return undefined;
    }
    // Nothing to press while saving. Closing the dialog now (back, Escape)
    // only hides it: the machine is still added, and a failure shows again.
    void this.#show({
      title: "Pairing…",
      copy: `Adding ${claimed.machineId} to your workspace.`,
      end: "none",
    });
    if (claimed.answer !== undefined) {
      try {
        await this.#deps.confirm(claimed.answer);
      } catch (error) {
        await this.#show({
          title: "Couldn't pair",
          copy: failureText(error, "confirm"),
          end: "close",
        });
        return undefined;
      }
    }
    try {
      await this.#deps.trust(claimed);
    } catch {
      await this.#show({
        title: "Couldn't pair",
        copy: `Couldn't add ${claimed.machineId} to your workspace. Reload the page to try again.`,
        end: "close",
      });
      return undefined;
    }
    return claimed.machineId;
  }

  /** Withdraw a claim the user did not confirm, so its host stops waiting. */
  #withdraw(claimed: ClaimedPairing): void {
    if (claimed.answer !== undefined) void this.#deps.cancel(claimed.answer);
  }

  /** Show `step`, opening the dialog if needed; resolves with the button pressed. */
  #show(step: PairStep): Promise<Answer> {
    this.#answer = Promise.withResolvers<Answer>();
    this.#step = step;
    this.dialog.show();
    return this.#answer.promise;
  }
}
