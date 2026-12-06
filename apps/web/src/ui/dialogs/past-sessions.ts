import type { ControlHandlers } from "../handlers";

/** How long Past sessions waits for a machine's answer before offering Retry. */
export const PAST_ANSWER_MS = 10_000;

/** The stored session New session's Start reopens, as Past sessions named it. */
export interface ResumeChoice {
  machineId: string;
  cwd: string;
  sessionId: string;
  title: string;
  ago: string;
}

/** The folder name a path ends in, either separator: a past session's project. */
export function projectName(cwd: string): string {
  return cwd.split(/[\\/]/).findLast((part) => part !== "") ?? cwd;
}

/** Whether a past session shows under the list's filter box: its title or
 *  its project's folder name holds the trimmed text, in any case. A blank
 *  filter shows every session. */
export function pastSessionMatches(
  choice: Pick<ResumeChoice, "title" | "cwd">,
  filter: string,
): boolean {
  const needle = filter.trim().toLocaleLowerCase();
  return (
    needle === "" ||
    choice.title.toLocaleLowerCase().includes(needle) ||
    projectName(choice.cwd).toLocaleLowerCase().includes(needle)
  );
}

/**
 * `PastSessions.svelte`'s props: New session's Past sessions toggle and the
 * list of a machine's stored sessions, each a tap from resuming it.
 *
 * The list starts closed and owns its open state, scope (one project or every
 * project) and answer deadline. It closes, and drops its deadline, when a row
 * is tapped, when the toggle is pressed again, when `machineId` changes, when
 * `cwd` changes while it lists one project, when the agent stops saying it
 * can list every project, and when the component is unmounted. New session
 * renders it only while open, so each open starts it closed.
 */
export interface PastSessionsProps {
  /** The machine New session starts on; Past sessions asks it. */
  machineId: string;
  /** The directory Start runs in (the chosen project or the typed path); "" when none. */
  cwd: string;
  /**
   * The machine's stored sessions (`ControlHandlers.history`). The owner
   * hands it again on every draw (`SpawnState.history`), which is how an
   * answer that landed since reaches the list. Undefined where no host can
   * answer: nothing shows.
   */
  history: ControlHandlers["history"];
  /** Runs the answer deadline and the loading text's delay and hold; defaults to the window's timer. */
  schedule?: ControlHandlers["schedule"];
  /** The clock for the loading text's hold; pass it with `schedule`. Defaults to Hardpoint's. */
  now?: ControlHandlers["now"];
  /** A start is being sent: every control is off. */
  disabled?: boolean;
  /** The machine is offline or no longer listed: the toggle cannot open the list. */
  offline?: boolean;
  /** A row was tapped: the list has closed, and Start should reopen `choice`. */
  onResume(choice: ResumeChoice): void;
  /** Bound out: the Past sessions toggle, for the owner to return focus to. */
  toggleRef?: HTMLElement | null;
}
