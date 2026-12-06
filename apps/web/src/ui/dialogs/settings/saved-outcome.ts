/** A saved choice's outcome, noting when it may not outlast this page load. */
export function savedOutcome(saved: boolean, text: string): string {
  return saved
    ? text
    : `${text} Browser storage is unavailable, so this choice may reset on reload.`;
}
