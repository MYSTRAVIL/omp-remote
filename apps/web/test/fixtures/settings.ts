import { flushSync } from "svelte";

/** The Settings page on screen, or undefined while the category list shows. */
export function shownSettingsPage(
  settings: ParentNode,
): HTMLElement | undefined {
  flushSync();
  return (
    settings.querySelector<HTMLElement>(".hp-settings-layout-page") ?? undefined
  );
}

/**
 * Open the Settings page named `label` with a tap on its row in the category
 * list, and return the page (a `section` named by its title). The test DOM
 * measures no width, so the layout is stacked: the list and one page take
 * turns, and a page must go Back (`settingsBack`) before another opens.
 */
export function openSettingsPage(
  settings: ParentNode,
  label: string,
): HTMLElement {
  if (shownSettingsPage(settings))
    throw new Error(`a Settings page is open; go back before opening ${label}`);
  const row = [
    ...settings.querySelectorAll<HTMLButtonElement>(".hp-settings-layout-row"),
  ].find((node) => node.textContent?.trim() === label);
  if (!row) throw new Error(`no Settings category "${label}"`);
  row.click();
  const page = shownSettingsPage(settings);
  if (!page) throw new Error(`the Settings page "${label}" did not open`);
  return page;
}

/** The open page's Back control returns to the category list. */
export function settingsBack(settings: ParentNode): void {
  const back = shownSettingsPage(settings)?.querySelector<HTMLButtonElement>(
    ".hp-settings-layout-head button",
  );
  if (!back) throw new Error("no Settings page with a Back control is open");
  back.click();
  flushSync();
}

/** The category names the list shows, in order. */
export function settingsCategories(settings: ParentNode): string[] {
  flushSync();
  return [
    ...settings.querySelectorAll<HTMLButtonElement>(".hp-settings-layout-row"),
  ].map((node) => node.textContent?.trim() ?? "");
}
