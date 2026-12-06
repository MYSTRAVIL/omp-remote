/**
 * Diagnostics for the notification paths: a tapped notification's record and
 * how its session opens, which notifications show when the user sees a
 * session, and what each push did, its after-push sweep included. They found
 * the Android close race fixed on 2026-12-01 (see `showQuietly` in
 * core/sw-push). Always on and console only: read them on `chrome://inspect`
 * or over adb, the page's lines in the page's console and the worker's in the
 * worker's.
 * Nothing is sent anywhere. A line names a notification by its tag (machine
 * and session id), never by its title or text.
 */

/** One diagnostics line: what happened, and the facts that tell its cause. */
export type NotifyLog = (
  event: string,
  detail?: Readonly<Record<string, unknown>>,
) => void;

/**
 * Writes each line to this context's console as one string, `[notify]
 * <event> key=value …`: `chrome://serviceworker-internals`, which shows a
 * worker's console with no DevTools attached (DevTools keeps a worker
 * running), prints an object argument as `[object Object]`.
 */
export const consoleNotifyLog: NotifyLog = (event, detail) => {
  console.info(formatNotifyLine(event, detail));
};

function formatNotifyLine(
  event: string,
  detail: Readonly<Record<string, unknown>> | undefined,
): string {
  const fields =
    detail === undefined
      ? []
      : Object.entries(detail).map(
          ([key, value]) =>
            `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
        );
  return ["[notify]", event, ...fields].join(" ");
}
