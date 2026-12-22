<script lang="ts" module>
  import type { UsageLimit } from "@omp-remote/protocol";

  const NO_USAGE =
    "No usage yet. A paired machine reports its plan limits a few seconds after its host-agent starts, if omp is signed in to a provider there.";

  /** A span as its two largest units: `4d 5h`, `3h 12m`, `12m`, `under 1m`. */
  function formatSpan(ms: number): string {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return "under 1m";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const mins = minutes % 60;
    if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
    if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
    return `${mins}m`;
  }

  /**
   * How far into its window a limit is, 0 to 1, or undefined when omp gives no
   * reset time or window length. The pace marker sits here: usage at this
   * share would be "on pace".
   */
  function windowElapsed(limit: UsageLimit, now: number): number | undefined {
    if (limit.resetsAt === undefined || !limit.windowMs) return undefined;
    const started = limit.resetsAt - limit.windowMs;
    return Math.min(1, Math.max(0, (now - started) / limit.windowMs));
  }

  /** The line under a limit's bar: reset countdown and pace. */
  function limitMeta(limit: UsageLimit, now: number): string {
    const parts: string[] = [];
    if (limit.resetsAt !== undefined)
      parts.push(
        limit.resetsAt > now
          ? `Resets in ${formatSpan(limit.resetsAt - now)}`
          : "Reset due",
      );
    const elapsed = windowElapsed(limit, now);
    if (elapsed !== undefined) {
      const headroom = Math.round((elapsed - limit.usedFraction) * 100);
      parts.push(
        headroom === 0
          ? "on pace"
          : headroom > 0
            ? `${headroom}% under pace`
            : `${-headroom}% over pace`,
      );
    }
    return parts.join(" · ");
  }
</script>

<script lang="ts">
  // Usage: each provider account's plan limits as meters, with reset
  // countdown and pace, and any machine whose last check failed. Opens from
  // the rail's Usage button; redraws on each store change (a `usage` frame,
  // a rename) and each minute while open, so readings, names, countdowns and
  // the "Out of date" flag stay current. Until a machine has reported (or
  // none can), the dialog shows meter skeletons past Hardpoint's skeleton
  // delay, never "No usage yet".
  import { Dialog, LoadRegion, type Loadable, Meter, Notice, Skeleton } from "@mystravil/hardpoint";
  import type { UsageOverview } from "../../core/machine-usage";
  import { timeAgo } from "../../core/time-format";
  import { tracker } from "../tracker.svelte";
  import type { DialogState } from "./dialog-state.svelte";
  import type { WorkspaceContext } from "./workspace-context";

  let { dialog, ctx }: { dialog: DialogState; ctx: WorkspaceContext } =
    $props();
  const uid = $props.id();
  const track = $derived(tracker(ctx.changes));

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
    return ctx.handlers.usage?.(shownAt) ?? { state: "ready", value: { accounts: [], failures: [] } };
  });
  const overview: UsageOverview = $derived(usage.state === "ready" ? usage.value : { accounts: [], failures: [] });
  const names = $derived.by(() => {
    track();
    return ctx.handlers.pairedMachines?.();
  });
  const machineName = (machineId: string): string =>
    ctx.tree.find((machine) => machine.machineId === machineId)?.label ??
    names?.get(machineId) ??
    machineId;
</script>

<!-- One limit as it loads: its label line, its bar and its detail line. -->
{#snippet meterSkeleton()}
  <div class="usage-meter-skeleton">
    <Skeleton width="8ch" />
    <Skeleton variant="block" height="12px" />
    <p class="usage-note"><Skeleton width="60%" /></p>
  </div>
{/snippet}

<!-- An account as it loads, as the content draws one. -->
{#snippet accountSkeleton()}
  <div class="usage-view">
    <div class="usage-account">
      <h3 class="hp-section-title"><Skeleton width="6ch" /></h3>
      <p class="usage-note"><Skeleton width="16ch" /></p>
      {@render meterSkeleton()}
      {@render meterSkeleton()}
    </div>
  </div>
{/snippet}

<Dialog
  bind:open={dialog.open}
  title="Usage"
  description="Plan limits"
  closeLabel="Close usage"
>
  <LoadRegion
    loading={usage.state === "pending"}
    status={usage.state === "pending"
      ? "Loading usage"
      : overview.accounts.length === 0
        ? "No usage yet"
        : `${overview.accounts.length} ${overview.accounts.length === 1 ? "account" : "accounts"}`}
    placeholder={accountSkeleton}
  >
    <div class="usage-view">
      {#if usage.state === "ready" && overview.accounts.length === 0}
        <p class="usage-note">{NO_USAGE}</p>
      {/if}
      {#each overview.accounts as account (account.key)}
        <section class="usage-account" aria-labelledby="{uid}-{account.key}">
          <header class="usage-account-head">
            <h3 id="{uid}-{account.key}" class="hp-section-title">
              {account.name}
            </h3>
            {#if account.stale}
              <span class="usage-stale">Out of date</span>
            {/if}
          </header>
          <p class="usage-note">
            From {machineName(account.machineId)}, updated {timeAgo(
              account.fetchedAt,
              shownAt,
            )}
          </p>
          {#if account.limits.length === 0}
            <p class="usage-note">omp reports no limits for this account.</p>
          {/if}
          {#each account.limits as limit, index (index)}
            {@const elapsed = windowElapsed(limit, shownAt)}
            <Meter
              label={limit.label}
              value={limit.usedFraction * 100}
              marker={elapsed === undefined ? undefined : elapsed * 100}
              detail={limitMeta(limit, shownAt)}
              tone={limit.status === "exhausted" ? "danger" : undefined}
            />
          {/each}
        </section>
      {/each}
      {#each overview.failures as failure (failure.machineId)}
        <Notice tone="danger">
          {machineName(failure.machineId)} could not read usage ({timeAgo(
            failure.checkedAt,
            shownAt,
          )}): {failure.error}
        </Notice>
      {/each}
    </div>
  </LoadRegion>
</Dialog>

<style>
  .usage-view {
    display: grid;
    gap: var(--space-6);
  }
  /* The grid's gap spaces the notices of machines that could not read usage. */
  .usage-view > :global(.hp-notice) {
    margin: 0;
  }
  .usage-account {
    display: grid;
    gap: var(--space-3);
  }
  .usage-account-head {
    display: flex;
    align-items: baseline;
    gap: var(--space-3);
  }
  .usage-account h3 {
    margin: 0;
  }
  .usage-stale {
    color: var(--warn);
    font-size: var(--type-caption);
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
</style>
