<script lang="ts" module>
  import type { PushState } from "../../../core/push-subscribe";
  import type { Choice } from "./PreferenceSelect.svelte";

  type NotifyDetail = "private" | "session" | "preview";

  const DETAILS: readonly Choice<NotifyDetail>[] = [
    { value: "private", label: "Private" },
    { value: "session", label: "Session" },
    { value: "preview", label: "Preview" },
  ];

  /** The line under the switch: what push really does on this device now. */
  function describeState(state: PushState, enabled: boolean): string {
    switch (state.status) {
      case "unsupported":
        return "This browser can't get push notifications here. On iPhone or iPad, add OMP Remote to your Home Screen and open it from there.";
      case "blocked":
        return `Notifications are blocked for OMP Remote. Allow them in this site's browser settings, or in your phone's settings for the installed app, then ${enabled ? "choose Try again" : "turn push notifications on"}.`;
      case "turning-on":
        return "Turning on push notifications…";
      case "turning-off":
        return "Turning off push notifications…";
      case "on":
        return "On. This device gets a notification when a session needs your attention.";
      case "failed":
        return `On, but this device isn't registered for notifications: ${state.problem}.`;
      case "off":
        return state.problem === undefined
          ? "Off. This device gets no push notifications."
          : `Couldn't turn on push notifications: ${state.problem}.`;
    }
  }
</script>

<script lang="ts">
  // Settings > Notifications: whether this device gets push notifications, and
  // whether they stay quiet while the app is on screen. The switch shows the
  // saved choice and the line under it what push really does here now; the
  // quiet switch waits until push is on. Follows the push controller while
  // open, so a registration finishing in the background shows at once. A
  // device still on the default choice turns push on as it signs in; that
  // line says so only once the wait has lasted past Hardpoint's skeleton
  // delay (then holds it), as no tap here asked for it. A tap here says so at
  // once.
  import { Button, type PendingClock, type PendingSchedule, Switch, delayed } from "@mystravil/hardpoint";
  import { untrack } from "svelte";
  import type { PushEnrolment } from "../../../core/push-subscribe";
  import { tracker } from "../../tracker.svelte";
  import PreferenceSelect from "./PreferenceSelect.svelte";
  import PreferenceSwitch from "./PreferenceSwitch.svelte";

  interface Props {
    push: PushEnrolment;
    /** Times the sign-in's turn-on line (`ControlHandlers.schedule`); the window's timer when undefined. */
    schedule?: PendingSchedule | undefined;
    /** The clock `schedule` runs on (`ControlHandlers.now`). */
    now?: PendingClock | undefined;
  }

  let { push, schedule, now }: Props = $props();

  const trackPush = $derived(tracker(push));
  const trackPreferences = $derived(tracker(push.preferences));
  /** A tap here turned push on or tried again: its progress is the user's own. */
  let asked = $state(false);
  /** The sign-in's own turn-on has lasted past the skeleton delay, and the hold after. */
  const signInLine = delayed(
    () => {
      trackPush();
      return !asked && push.state.status === "turning-on";
    },
    { schedule: untrack(() => schedule), now: untrack(() => now) },
  );
  /** What push does here now and what is saved, read again after every change. */
  const view = $derived.by(() => {
    trackPush();
    trackPreferences();
    const { preferences, state } = push;
    const enabled = preferences.enabled;
    const unsupported = state.status === "unsupported";
    const signingIn = !asked && (state.status === "turning-on" || signInLine.current);
    return {
      // The saved choice, or the one being made; never "on" where push can't work.
      on: !unsupported && (enabled || state.status === "turning-on"),
      unsupported,
      retry: enabled && (state.status === "failed" || state.status === "blocked"),
      description: signingIn
        ? signInLine.current
          ? describeState({ status: "turning-on" }, enabled)
          : ""
        : describeState(state, enabled),
      quietWhileOpen: preferences.quietWhileOpen,
      notifyDetail: preferences.notifyDetail,
    };
  });

  const stateId = $props.id();
  let status = $state("");
  let pushSwitch = $state<HTMLElement | null>(null);
  let retryButton = $state<HTMLElement | null>(null);

  function setPush(on: boolean): void {
    status = "";
    asked = true;
    void push.setEnabled(on);
  }

  // Hiding the focused Try again would drop focus to the page.
  $effect.pre(() => {
    if (!view.retry && retryButton && document.activeElement === retryButton) pushSwitch?.focus();
  });
</script>

<p class="section-copy">
  Notifications are end-to-end encrypted, so the relay passes them on without reading them, and
  each goes away once its session is answered. Notification detail sets how much one shows on
  this device's lock screen.
</p>
<p class="section-copy">
  A machine sends one only after you have been away from its keyboard and mouse for a while; set
  how long for each machine under Machines. It sends none for a session you already saw in its
  terminal there or in this app, and it sends at once while you are giving sessions commands from this app. You
  can't choose which kinds of notifications you get yet.
</p>
<div class="push">
  <Switch
    label="Push notifications"
    aria-describedby={stateId}
    disabled={view.unsupported}
    bind:checked={() => view.on, setPush}
    bind:ref={pushSwitch}
  />
  <p class="hp-caption state" id={stateId} role="status">{view.description}</p>
  {#if view.retry}
    <div class="retry">
      <Button variant="secondary" bind:ref={retryButton} onclick={() => setPush(true)}>
        Try again
      </Button>
    </div>
  {/if}
</div>
<PreferenceSwitch
  label="Quiet while the app is open"
  hint="OMP Remote hides new notifications while it is on screen on this device. After you switch away, they show as usual."
  checked={view.quietWhileOpen}
  disabled={!view.on}
  save={(on) => push.preferences.setQuietWhileOpen(on)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Notification detail"
  choices={DETAILS}
  value={view.notifyDetail}
  hint="Private: only that something needs you. Session: which session and why. Preview: also the question or last reply."
  save={(level) => push.preferences.setNotifyDetail(level)}
  onoutcome={(text) => (status = text)}
/>
<p class="field-hint preference-status" role="status">{status}</p>

<style>
  .push {
    margin: var(--space-5) 0;
  }
  .state {
    margin: 0;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .retry {
    margin-top: var(--space-3);
  }
</style>
