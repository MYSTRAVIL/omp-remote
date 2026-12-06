<script lang="ts">
  // Every workspace dialog, mounted once into the workspace root. Each
  // portals to the body while it is open.
  import AboutDialog from "./AboutDialog.svelte";
  import SettingsDialog from "./SettingsDialog.svelte";
  import SpawnDialog from "./SpawnDialog.svelte";
  import UsageDialog from "./UsageDialog.svelte";
  import type { DialogHostProps } from "./workspace-context";

  let { ctx, settings, about, usage, spawn, settingsPages, focusPair }: DialogHostProps = $props();
</script>

<SettingsDialog dialog={settings} {about} {ctx} pages={settingsPages} {focusPair} />
<AboutDialog dialog={about} />
<UsageDialog dialog={usage} {ctx} />
<SpawnDialog {spawn} />
