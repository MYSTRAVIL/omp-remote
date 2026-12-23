<script lang="ts" module>
  import type { AppearanceDensity, AppearanceTheme, UsageLayout } from "../../../core/appearance-preferences";
  import type { Choice } from "./PreferenceSelect.svelte";

  const THEMES: readonly Choice<AppearanceTheme>[] = [
    { value: "system", label: "System" },
    { value: "dark", label: "Dark" },
    { value: "light", label: "Light" },
  ];
  const DENSITIES: readonly Choice<AppearanceDensity>[] = [
    { value: "comfortable", label: "Comfortable" },
    { value: "compact", label: "Compact" },
  ];
  const USAGE_LAYOUTS: readonly Choice<UsageLayout>[] = [
    { value: "limit", label: "By limit" },
    { value: "account", label: "By account" },
  ];
</script>

<script lang="ts">
  // Settings > Appearance: the theme, density, date and time format and Usage
  // layout of this browser. A choice applies to the whole app at once; each dropdown always
  // shows what is saved.
  import { type DateTimePreference, dateTimePreferences, formatDateTime } from "@mystravil/hardpoint";
  import type { AppearancePreferences } from "../../../core/appearance-preferences";
  import { tracker } from "../../tracker.svelte";
  import PreferenceSelect from "./PreferenceSelect.svelte";

  interface Props {
    appearance: AppearancePreferences;
  }

  let { appearance }: Props = $props();

  const track = $derived(tracker(appearance));
  /** What is saved now, read again after every change. */
  const saved = $derived.by(() => {
    track();
    return {
      theme: appearance.theme,
      density: appearance.density,
      timeFormat: appearance.timeFormat,
      usageLayout: appearance.usageLayout,
    };
  });
  /** The page's opening moment, written as a format would write it, so the
   *  hint and the outcome show what a choice does. */
  const opened = Date.now();
  const sampleOf = (preference: DateTimePreference): string =>
    formatDateTime(opened, { preference, now: opened });
  let status = $state("");
</script>

<p class="section-copy">
  These apply to this browser, right away. Your other devices keep their own.
</p>
<PreferenceSelect
  label="Theme"
  choices={THEMES}
  value={saved.theme}
  hint="System follows this device's light or dark setting as it changes."
  save={(value) => appearance.setTheme(value)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Density"
  choices={DENSITIES}
  value={saved.density}
  hint="Compact tightens the session list, settings and the conversation."
  save={(value) => appearance.setDensity(value)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Date and time"
  choices={dateTimePreferences}
  value={saved.timeFormat}
  hint={`Message times and the dates in Settings, such as ${sampleOf(saved.timeFormat)}. System follows this browser's language.`}
  save={(value) => appearance.setTimeFormat(value)}
  outcome={(choice) => `Dates and times now read like ${sampleOf(choice.value)} in this browser.`}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Usage layout"
  choices={USAGE_LAYOUTS}
  value={saved.usageLayout}
  hint="By limit shows each plan limit with your accounts under it. By account shows each account with its limits."
  save={(value) => appearance.setUsageLayout(value)}
  onoutcome={(text) => (status = text)}
/>
<p class="field-hint preference-status" role="status">{status}</p>
