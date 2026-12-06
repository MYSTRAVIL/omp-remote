// Which views this browser tab has loaded, as Hardpoint's demo app keeps it
// (`src/routes/app/first-load.ts` in the Hardpoint repo). The first load of
// a view in a session is an infrequent moment, so the app renders it in
// Hardpoint's expressive motion tier; every later load is quiet. The record
// is one sessionStorage key: a tab (an installed app's window) has its own,
// closing it drops it, and a reload in the same tab is no first load.
// Hardpoint never decides when a moment is expressive; the app does.

/** The app's views that have a first load: the sign-in screen and the workspace. */
export type FirstLoadView = "sign-in" | "workspace";

const KEY = "omp-remote:first-loads";
const VIEWS: readonly string[] = [
  "sign-in",
  "workspace",
] satisfies FirstLoadView[];

function isView(value: unknown): value is FirstLoadView {
  return typeof value === "string" && VIEWS.includes(value);
}

/** Where sessionStorage is blocked the record lives here, for this page load. */
let memory: FirstLoadView[] = [];

function read(): FirstLoadView[] {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? saved.filter(isView) : [];
  } catch {
    return memory;
  }
}

/**
 * True the first time `view` loads in this tab, and records it. Call once
 * while the view initialises and keep the answer for the life of the view.
 */
export function firstLoad(view: FirstLoadView): boolean {
  const seen = read();
  if (seen.includes(view)) return false;
  memory = [...seen, view];
  try {
    sessionStorage.setItem(KEY, JSON.stringify(memory));
  } catch {
    // Storage is off: the in-memory record holds until the page reloads.
  }
  return true;
}
