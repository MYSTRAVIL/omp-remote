<script lang="ts" module>
  import type { SettingsLayoutItem } from "@mystravil/hardpoint";
  import type { ControlHandlers } from "../handlers";
  import type { SettingsPage } from "./workspace-context";

  interface Category extends SettingsLayoutItem {
    value: SettingsPage;
    shown(handlers: ControlHandlers): boolean;
  }

  /** Every category, in order, and whether this workspace shows it. */
  const CATEGORIES: readonly Category[] = [
    // Local dev has no sign-in, so nothing in Account applies there.
    { value: "account", label: "Account", shown: (h) => h.onSignOut !== undefined },
    { value: "machines", label: "Machines", shown: () => true },
    { value: "projects", label: "Projects", shown: () => true },
    { value: "launch", label: "New sessions", shown: () => true },
    { value: "chat", label: "Chat", shown: () => true },
    { value: "notifications", label: "Notifications", shown: (h) => h.push !== undefined },
    { value: "appearance", label: "Appearance", shown: (h) => h.appearance !== undefined },
    { value: "about", label: "About", shown: () => true },
  ];
</script>

<script lang="ts">
  // Settings: one page per category (Hardpoint SettingsLayout), full screen on
  // a phone. Where the layout is narrower than 600 px the category list and
  // one page take turns, and Back (or Android back) returns to the list;
  // wider, the list stays beside the open page. Only the page on screen is
  // mounted. Each opening starts with no page chosen: the list, or side by
  // side the first page; Pair a machine opens Machines (`WorkspaceDialogs`).
  // A press outside closes it, as it does Usage: Hardpoint's full-screen
  // dialog ignores one to keep typed input, but most settings apply at once,
  // and the phone's full-screen form has no outside to press.
  import { Dialog, SettingsLayout } from "@mystravil/hardpoint";
  import type { DialogState } from "./dialog-state.svelte";
  import type { SettingsPages } from "./settings-pages.svelte";
  import AboutSection from "./settings/AboutSection.svelte";
  import AccountSection from "./settings/AccountSection.svelte";
  import AppearanceSection from "./settings/AppearanceSection.svelte";
  import ChatSection from "./settings/ChatSection.svelte";
  import LaunchSection from "./settings/LaunchSection.svelte";
  import MachinesSection from "./settings/MachinesSection.svelte";
  import NotificationsSection from "./settings/NotificationsSection.svelte";
  import ProjectsSection from "./settings/ProjectsSection.svelte";
  import type { WorkspaceContext } from "./workspace-context";

  interface Props {
    dialog: DialogState;
    /** The About dialog, opened from Settings > About. */
    about: DialogState;
    ctx: WorkspaceContext;
    /** The open page, which `WorkspaceDialogs` sets as Settings opens. */
    pages: SettingsPages;
    /** Opened to pair a machine: the pairing code field takes focus. */
    focusPair: boolean;
  }

  let { dialog, about, ctx, pages, focusPair }: Props = $props();
  let panel = $state<HTMLElement | null>(null);

  const shown = $derived(CATEGORIES.filter((category) => category.shown(ctx.handlers)));
</script>

<Dialog
  bind:open={dialog.open}
  bind:ref={panel}
  title="Settings"
  closeLabel="Close settings"
  fullscreen
  interactOutsideBehavior="close"
  class="settings-dialog"
  onOpenAutoFocus={(event: Event) => {
    if (!focusPair) return;
    const code = panel?.querySelector<HTMLInputElement>(".pair-code");
    if (!code) return;
    event.preventDefault();
    code.scrollIntoView({ block: "center" });
    code.focus({ preventScroll: true });
  }}
>
  <SettingsLayout
    items={shown}
    label="Settings categories"
    titleAs="h3"
    bind:value={() => pages.value, (value) => (pages.value = value)}
    bind:stacked={() => pages.stacked, (stacked) => (pages.stacked = stacked)}
  >
    {#snippet page(category: Category)}
      {#if category.value === "account"}
        <AccountSection {ctx} />
      {:else if category.value === "machines"}
        <MachinesSection
          {ctx}
          onforget={(machineId) => ctx.launch.forgetMachine(machineId)}
          onpairing={(running) => pages.pairing(running)}
        />
      {:else if category.value === "projects"}
        <ProjectsSection {ctx} />
      {:else if category.value === "launch"}
        <LaunchSection {ctx} />
      {:else if category.value === "chat"}
        <ChatSection chat={ctx.chat} />
      {:else if category.value === "notifications" && ctx.handlers.push}
        <NotificationsSection push={ctx.handlers.push} schedule={ctx.handlers.schedule} now={ctx.handlers.now} />
      {:else if category.value === "appearance" && ctx.handlers.appearance}
        <AppearanceSection appearance={ctx.handlers.appearance} />
      {:else if category.value === "about"}
        <AboutSection {ctx} onabout={() => about.show()} />
      {/if}
    {/snippet}
  </SettingsLayout>
</Dialog>
