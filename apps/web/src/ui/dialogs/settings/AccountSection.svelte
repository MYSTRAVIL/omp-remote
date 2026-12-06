<script lang="ts">
  // Settings > Account: signing this browser out, whether this device keeps
  // its sign-in, the passkeys that can sign in (each revocable after a fresh
  // check, except the only one) and adding one, the machines that can connect
  // (each revocable after a fresh check), whether the password signs in, and
  // signing out everywhere. Its state and requests live in `ctx.account`, so a
  // request outlives a closed Settings; mounting fetches fresh lists unless
  // one is still in flight.
  import { Button, Switch, Tag, formatDateTime } from "@mystravil/hardpoint";
  import { flushSync, onMount } from "svelte";
  import { capabilities } from "../../../core/capabilities";
  import { timeAgo } from "../../../core/time-format";
  import { timeFormatReader } from "../../date-time";
  import HttpNotice from "../../notices/HttpNotice.svelte";
  import { tracker } from "../../tracker.svelte";
  import type { WorkspaceContext } from "../workspace-context";
  import AccountRow from "./AccountRow.svelte";
  import AccountStep from "./AccountStep.svelte";
  import {
    type FocusTarget,
    machineStep,
    passkeyLabel,
    passkeyStep,
  } from "./account-state.svelte";
  import { savedOutcome } from "./saved-outcome";

  let { ctx }: { ctx: WorkspaceContext } = $props();
  const uid = $props.id();
  const account = $derived(ctx.account);
  const signIn = $derived(ctx.handlers.signIn);
  const trackSignIn = $derived(signIn && tracker(signIn));
  /** Settings > Appearance > Date and time: a change there redraws the dates here. */
  const timeFormat = $derived(timeFormatReader(ctx.handlers.appearance));
  /** When a passkey was created or a machine joined: the date alone. */
  const dateOf = (at: number): string => formatDateTime(at, { preference: timeFormat(), shape: "date" });
  /** Said once, on a plain-HTTP page: what the browser turns off there. */
  const secure = capabilities().secure;
  let root = $state<HTMLElement | null>(null);
  let keepStatus = $state("");

  /** Move focus to `target` once the DOM shows the change that called for it. */
  function focus(target: FocusTarget): void {
    flushSync();
    const node = [...(root?.querySelectorAll<HTMLElement>("[data-focus]") ?? [])].find(
      (candidate) => candidate.dataset.focus === target,
    );
    node?.focus();
  }

  onMount(() => {
    const detach = account.attach(focus);
    account.opened();
    return detach;
  });

  function keep(on: boolean): void {
    if (signIn === undefined) return;
    keepStatus = savedOutcome(
      signIn.setKeepSignedIn(on),
      on
        ? "Keep me signed in is on. It applies the next time you sign in on this device."
        : "Keep me signed in is off. This device forgot its sign-in; this tab stays signed in until you close it.",
    );
  }

  function retry(event: MouseEvent): void {
    // Try again goes as the lists load: keep focus inside the section.
    if (document.activeElement === event.currentTarget) focus("passkeys");
    void account.load();
  }
</script>

{#snippet when(at: number | null, text: (at: number) => string)}
  {@const moment = new Date(at ?? Number.NaN)}
  {#if at === null || Number.isNaN(moment.getTime())}unknown{:else}<time
      datetime={moment.toISOString()}
      title={formatDateTime(moment, { preference: timeFormat(), shape: "full" })}>{text(at)}</time
    >{/if}
{/snippet}

{#if ctx.handlers.onSignOut !== undefined}
  <div class="account" bind:this={root}>
    {#if !secure}
      <HttpNotice />
    {/if}
    <p class="section-copy">
      Signing out returns this browser to the sign-in screen and clears a remembered sign-in. Machines paired here stay paired.
    </p>
    {#if account.mode("sign-out") === "view"}
      <Button variant="secondary" data-focus="sign-out/opener" onclick={() => account.open("sign-out")}>Sign out</Button>
    {/if}
    <AccountStep
      {account}
      step="sign-out"
      checked={false}
      question="Sign out of this device?"
      detail="This browser returns to the sign-in screen and stops getting notifications. Machines paired here stay paired."
      action="Sign out"
      go={() => ctx.handlers.onSignOut?.()}
    />
    {#if signIn !== undefined}
      <div class="keep">
        <Switch
          label="Keep me signed in"
          hint="Turning this on applies the next time you sign in. Turning it off forgets this device's sign-in now; this tab stays signed in until you close it."
          bind:checked={
            () => {
              trackSignIn?.();
              return signIn.keepSignedIn;
            },
            keep
          }
        />
        <p class="field-hint status" role="status">{keepStatus}</p>
      </div>
    {/if}
    {#if ctx.handlers.account !== undefined}
      <div hidden={!account.passkeysShown}>
        <h4 id="{uid}-passkeys" class="settings-subtitle" tabindex="-1" data-focus="passkeys">Passkeys</h4>
        <p class="section-copy">
          These passkeys can sign in to your workspace. Revoking one signs out any device that signed in with it.
        </p>
        {#if account.passkeys.length > 0}
          <ul class="list" aria-labelledby="{uid}-passkeys" aria-busy={account.loading || undefined}>
            {#each account.passkeys as passkey (passkey.id)}
              {@const label = passkeyLabel(passkey)}
              <AccountRow
                {account}
                step={passkeyStep(passkey.id)}
                revokeLabel={passkey.current ? `Revoke ${label}, this device's passkey` : `Revoke ${label}`}
                disabled={account.passkeyRevokeDisabled}
                describedby={account.only ? `${uid}-only` : undefined}
                question={passkey.current ? "Revoke this device's passkey?" : `Revoke ${label}?`}
                detail={`${
                  passkey.current
                    ? "This device is signed out, and this passkey can't sign in again."
                    : "It can't sign in again, and any device signed in with it is signed out."
                } ${account.askText}`}
                action="Revoke passkey"
                go={() => void account.revokePasskey(passkey)}
              >
                {#snippet name()}Passkey {passkey.id.slice(0, 8)}{#if passkey.current}<Tag as="span">This device</Tag>{/if}{/snippet}
                {#snippet meta()}Created {@render when(passkey.createdAt, dateOf)} · Last used {@render when(
                    passkey.lastUsedAt,
                    (at) => timeAgo(at, Date.now()),
                  )}{/snippet}
              </AccountRow>
            {/each}
          </ul>
        {/if}
        {#if account.only}
          <p id="{uid}-only" class="field-hint status">You can't remove your only passkey.</p>
        {/if}
        <p class="field-hint status" role="status">{account.passkeysStatus}</p>
      </div>
      {#if account.retry}
        <div class="block">
          <Button variant="secondary" onclick={retry}>Try again</Button>
        </div>
      {/if}
      {#if account.addShown}
        <div class="block">
          {#if account.mode("add") === "view"}
            <Button
              variant="secondary"
              disabled={account.busy}
              data-focus="add/opener"
              onclick={() => account.open("add")}>Add a passkey</Button
            >
          {/if}
          <AccountStep
            {account}
            step="add"
            question="Add a passkey on this device?"
            detail="Your device then asks you to create the passkey. {account.askText}"
            action="Add passkey"
            go={() => void account.addPasskey()}
          />
        </div>
      {/if}
      {#if account.passwordShown}
        <div class="block">
          <Switch
            label="Password sign-in"
            hint="Turning it off leaves passkeys as the only way to sign in. It needs a passkey sign-in and at least one passkey."
            disabled={account.passwordSwitchDisabled}
            bind:checked={() => account.passwordSwitch, (on) => void account.setPasswordSignIn(on)}
          />
          <p class="field-hint status" role="status">{account.passwordStatus}</p>
        </div>
      {/if}
      <h4 id="{uid}-machines" class="settings-subtitle" tabindex="-1" data-focus="machines">
        Machines on this server
      </h4>
      <p class="section-copy">
        These machines can connect to this server. To bring back a revoked machine, run <code>omp-remote pair</code> on it.
      </p>
      {#if account.machines.length > 0}
        <ul class="list" aria-labelledby="{uid}-machines" aria-busy={account.loading || undefined}>
          {#each account.machines as machine (machine.machineId)}
            <AccountRow
              {account}
              step={machineStep(machine.machineId)}
              revokeLabel="Revoke {machine.machineId}"
              disabled={account.busy}
              question="Revoke {machine.machineId}?"
              detail="It can't connect to this server until it joins again. {account.askText}"
              action="Revoke machine"
              go={() => void account.revokeMachine(machine)}
            >
              {#snippet name()}{machine.machineId}{/snippet}
              {#snippet meta()}{machine.online
                  ? "Online"
                  : machine.lastSeenAt === undefined
                    ? "Never seen"
                    : `Last seen ${timeAgo(machine.lastSeenAt, Date.now())}`} · Joined {@render when(
                  machine.joinedAt,
                  dateOf,
                )}{/snippet}
            </AccountRow>
          {/each}
        </ul>
      {/if}
      <p class="field-hint status" role="status">{account.machinesStatus}</p>
      <h4 class="settings-subtitle">Sign out everywhere</h4>
      <p class="section-copy">
        Ends every sign-in, on this device and all your others. Paired machines stay paired.
      </p>
      {#if account.mode("everywhere") === "view"}
        <Button
          variant="secondary"
          disabled={account.busy}
          data-focus="everywhere/opener"
          onclick={() => account.open("everywhere")}>Sign out everywhere, including this device</Button
        >
      {/if}
      <AccountStep
        {account}
        step="everywhere"
        question="Sign out on every device, including this one?"
        detail="Every device returns to the sign-in screen, this one too. {account.askText}"
        action="Sign out everywhere"
        go={() => void account.signOutEverywhere()}
      />
      <p class="field-hint status" role="status">{account.everywhereStatus}</p>
    {/if}
  </div>
{/if}

<style>
  .keep,
  .settings-subtitle {
    margin-top: var(--space-6);
  }
  .block {
    margin-top: var(--space-4);
  }
  .list {
    margin: var(--space-4) 0 0;
    padding: 0;
    list-style: none;
    border: 1px solid var(--border);
  }
  .status:not(:empty) {
    margin-top: var(--space-3);
    color: var(--text);
  }
</style>
