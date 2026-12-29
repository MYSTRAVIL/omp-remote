<script lang="ts" module>
  const NO_USAGE =
    "No usage yet. A paired machine reports its plan limits a few seconds after its host-agent starts, if omp is signed in to a provider there.";
</script>

<script lang="ts">
  // Usage: the plan limits of every account the paired machines are signed in
  // to, and any machine whose last check failed. `viewUsage` decides what to
  // show; this draws it, each limit with its accounts or each account with its
  // limits (Settings > Appearance > Usage layout). By limit, each limit folds
  // to its first line. Opens from the rail's Usage
  // button; redraws on each store change (a `usage` frame, a rename) and each
  // minute while open, so readings, names, countdowns and old readings stay
  // current. Until a machine has reported (or none can), the dialog shows
  // skeletons past Hardpoint's skeleton delay, never "No usage yet".
  import { Dialog, LoadRegion, type Loadable, Meter, MeterGroup, Notice, Skeleton } from "@mystravil/hardpoint";
  import { type AccountMeter, type ProviderView, formatClock, viewUsage } from "@mystravil/omp-usage";
  import type { UsageOverview } from "../../core/machine-usage";
  import { timeAgo } from "../../core/time-format";
  import { clockFormat, timeFormatReader } from "../date-time";
  import { tracker } from "../tracker.svelte";
  import type { DialogState } from "./dialog-state.svelte";
  import UsageMeter from "./UsageMeter.svelte";
  import { RESET_MARK, resetTimes, rowValue, spokenValue, toneOf } from "./usage-words";
  import type { WorkspaceContext } from "./workspace-context";

  let { dialog, ctx }: { dialog: DialogState; ctx: WorkspaceContext } =
    $props();
  const uid = $props.id();
  const track = $derived(tracker(ctx.changes));
  const appearance = $derived(ctx.handlers.appearance);
  const trackAppearance = $derived(appearance && tracker(appearance));

  let now = $state(Date.now());
  $effect(() => {
    if (!dialog.open) return;
    now = Date.now();
    const tick = setInterval(() => {
      now = Date.now();
    }, 60_000);
    return () => clearInterval(tick);
  });

  // Countdowns and pace move by the minute; nothing finer is shown.
  const shownAt = $derived(Math.floor(now / 60_000) * 60_000);
  // The handlers read the store, which Svelte does not see change: `track`
  // reruns these on its next change.
  const usage: Loadable<UsageOverview> = $derived.by(() => {
    track();
    return ctx.handlers.usage?.() ?? { state: "ready", value: { accounts: [], failures: [] } };
  });
  const overview: UsageOverview = $derived(usage.state === "ready" ? usage.value : { accounts: [], failures: [] });
  const providers = $derived(viewUsage(overview.accounts, shownAt));
  const layout = $derived.by(() => {
    trackAppearance?.();
    return appearance?.usageLayout ?? "limit";
  });
  /** Whether the user folded this limit on this device. */
  const isFolded = (key: string): boolean => {
    trackAppearance?.();
    return appearance?.isUsageLimitFolded(key) ?? false;
  };
  const timeFormat = $derived(timeFormatReader(appearance));
  /** A reset's clock time in the format chosen in Settings > Appearance. */
  const clock = (at: number): string => formatClock(at, shownAt, clockFormat(timeFormat(), shownAt));
  const names = $derived.by(() => {
    track();
    return ctx.handlers.pairedMachines?.();
  });
  const machineName = (machineId: string): string =>
    ctx.tree.find((machine) => machine.machineId === machineId)?.label ??
    names?.get(machineId) ??
    machineId;

  /** The end of an account's row: "1d 16h · Fri 9 AM", or "40m old". A narrow
   *  row breaks it only between the countdown and the clock time. */
  function rowDetail(meter: AccountMeter): string | undefined {
    const times = resetTimes(meter, clock, meter.age);
    return (
      times &&
      [times.in, times.at]
        .flatMap((part) => part?.replaceAll(" ", "\u00a0") ?? [])
        .join("\u00a0· ")
    );
  }
</script>

<!-- One limit as it loads: its name line, its bar and its accounts' rows. -->
{#snippet limitSkeleton()}
  <div class="usage-meter-skeleton">
    <p class="usage-line"><Skeleton width="8ch" /></p>
    <Skeleton variant="block" height="12px" />
    <div class="usage-line-pair">
      <p class="usage-line"><Skeleton width="100%" /></p>
      <p class="usage-line"><Skeleton width="100%" /></p>
    </div>
  </div>
{/snippet}

<!-- A provider as it loads, as the content draws one. -->
{#snippet usageSkeleton()}
  <div class="usage-view">
    <div class="usage-group">
      <h3 class="hp-section-title"><Skeleton width="6ch" /></h3>
      {@render limitSkeleton()}
      {@render limitSkeleton()}
    </div>
  </div>
{/snippet}

{#snippet inUseDot()}<span class="usage-dot"></span>{/snippet}
{#snippet noDot()}<span class="usage-dot off"></span>{/snippet}

{#snippet noLimits()}
  <p class="usage-note">omp reports no limits for this account.</p>
{/snippet}

<!-- Each limit over all accounts, then each account's part of it. -->
{#snippet byLimit(provider: ProviderView)}
  <section class="usage-group" aria-labelledby="{uid}-{provider.provider}">
    <h3 id="{uid}-{provider.provider}" class="hp-section-title">{provider.name}</h3>
    {#each provider.limits as { label, total, accounts } (label)}
      {@const only = accounts.length === 1 ? accounts[0] : undefined}
      {@const key = `${provider.provider}:${label}`}
      <UsageMeter
        {label}
        account={provider.accounts.length > 1 ? only?.account : undefined}
        meter={total}
        words={total.verdict?.text}
        {clock}
        age={total.age}
        folded={isFolded(key)}
        onfold={appearance && ((folded) => appearance.setUsageLimitFolded(key, folded))}
        children={only ? undefined : rows}
      />
      {#snippet rows()}
        <MeterGroup label="{label} by account">
          {#each accounts as account (account.accountId)}
            <Meter
              compact
              segments={20}
              label={account.account}
              lead={account.inUse ? inUseDot : noDot}
              value={account.used * 100}
              marker={account.elapsed === undefined ? undefined : account.elapsed * 100}
              valueText={rowValue(account, accounts)}
              detail={rowDetail(account)}
              tone={toneOf(account)}
              warnAt={null}
              dangerAt={null}
              class={account.stale ? "stale" : undefined}
              aria-valuetext={spokenValue(account, account.verdict?.text, account.inUse)}
            />
          {/each}
        </MeterGroup>
      {/snippet}
    {:else}
      {@render noLimits()}
    {/each}
    {@render savedResets(provider)}
  </section>
{/snippet}

<!-- The provider's shared limits in total, then each account with all of its own. -->
{#snippet byAccount(provider: ProviderView)}
  {@const shared = provider.limits.filter((limit) => limit.accounts.length > 1)}
  {#if shared.length > 0}
    <section class="usage-group" aria-labelledby="{uid}-{provider.provider}">
      <h3 id="{uid}-{provider.provider}" class="hp-section-title">
        {provider.name}, {provider.accounts.length} accounts
      </h3>
      {#each shared as { label, total } (label)}
        <UsageMeter {label} meter={total} words={total.pace} {clock} age={total.age} resets="Next reset in" />
      {/each}
    </section>
  {/if}
  {#each provider.accounts as account (account.id)}
    <section class="usage-group" aria-labelledby="{uid}-{account.id}">
      <h3 id="{uid}-{account.id}" class="hp-section-title">
        {#if account.inUse}{@render inUseDot()}{/if}
        {account.title}{#if account.inUse}<span class="hp-visually-hidden">, in use</span>{/if}
      </h3>
      {#each account.limits as limit (limit.label)}
        <UsageMeter label={limit.label} meter={limit} words={limit.pace} {clock} age={account.age} />
      {:else}
        {@render noLimits()}
      {/each}
    </section>
  {/each}
  {@render savedResets(provider)}
{/snippet}

{#snippet savedResets(provider: ProviderView)}
  {#if provider.savedResets.length > 0}
    <section class="usage-saved" aria-labelledby="{uid}-{provider.provider}-saved">
      <h4 id="{uid}-{provider.provider}-saved">Saved resets</h4>
      <ul>
        {#each provider.savedResets as reset}
          <li class={{ soon: reset.soon }}>
            <span class="usage-saved-account"><span aria-hidden="true">{RESET_MARK}</span> {reset.account}</span>
            <span>{[reset.count > 1 ? `${reset.count}×` : undefined, reset.clears].filter((part) => part !== undefined).join(" ")}</span>
            {#if reset.expiresAt !== undefined}
              <span class="usage-saved-expiry">expires {clock(reset.expiresAt)}</span>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
{/snippet}

<Dialog bind:open={dialog.open} title="Usage" closeLabel="Close usage">
  <LoadRegion
    loading={usage.state === "pending"}
    status={usage.state === "pending"
      ? "Loading usage"
      : overview.accounts.length === 0
        ? "No usage yet"
        : `${overview.accounts.length} ${overview.accounts.length === 1 ? "account" : "accounts"}`}
    placeholder={usageSkeleton}
  >
    <div class="usage-view">
      {#if usage.state === "ready" && overview.accounts.length === 0}
        <p class="usage-note">{NO_USAGE}</p>
      {/if}
      {#each providers as provider (provider.provider)}
        {#if layout === "account"}
          {@render byAccount(provider)}
        {:else}
          {@render byLimit(provider)}
        {/if}
      {/each}
      {#each overview.failures as failure (failure.machineId)}
        <Notice tone="danger">
          {machineName(failure.machineId)} could not read usage ({timeAgo(
            failure.checkedAt,
            shownAt,
          )}): {failure.error}
        </Notice>
      {/each}
      {#if overview.newest}
        <p class="usage-note">
          Newest reading: {machineName(overview.newest.machineId)}, {timeAgo(
            overview.newest.fetchedAt,
            shownAt,
          )}
        </p>
      {/if}
    </div>
  </LoadRegion>
</Dialog>

<style>
  .usage-view {
    /* The grid's gap spaces the notices of machines that could not read usage. */
    --notice-gap: 0px;
    display: grid;
    gap: var(--space-6);
  }
  .usage-group {
    display: grid;
    gap: var(--space-5);
    min-width: 0;
  }
  .usage-group h3,
  .usage-saved h4 {
    margin: 0;
  }
  .usage-group h3 {
    margin-block-end: calc(var(--space-2) * -1);
  }
  /* An old reading, as in UsageMeter. */
  .usage-group :global(.hp-meter.stale) {
    --text: var(--muted);
    --accent: var(--muted);
  }
  /* On the narrowest phones the columns of an account's row stand closer (Meter
     spaces them by --space-3), and the reset time wraps before a short name
     breaks. */
  @media (max-width: 374px) {
    .usage-group :global(.hp-meter-group) {
      --space-3: var(--space-2);
    }
    .usage-group :global(.hp-meter-label) {
      min-width: 3.5em;
    }
  }
  .usage-dot {
    display: inline-block;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--text);
  }
  .usage-dot.off {
    background: none;
  }
  h3 > .usage-dot {
    margin-inline-end: var(--space-1);
    vertical-align: middle;
  }
  .usage-saved h4 {
    font-size: var(--type-body);
    font-weight: inherit;
    line-height: 24px;
  }
  .usage-saved ul {
    display: grid;
    gap: var(--space-2);
    margin: var(--space-2) 0 0;
    padding: 0;
    list-style: none;
  }
  .usage-saved li {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--space-3);
    color: var(--muted);
    font-size: var(--type-dense);
    line-height: 20px;
  }
  .usage-saved li.soon {
    color: var(--text);
  }
  .usage-saved-expiry {
    margin-inline-start: auto;
  }
  .usage-note {
    margin: 0;
    color: var(--muted);
    font-size: var(--type-caption);
    line-height: 18px;
  }
  .usage-meter-skeleton {
    display: grid;
    gap: var(--space-2);
  }
  .usage-line-pair {
    display: grid;
    gap: var(--space-1);
  }
  .usage-line {
    max-width: none;
    margin: 0;
    line-height: 24px;
  }
</style>
