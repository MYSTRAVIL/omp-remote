<script lang="ts" module>
  import type { RelayState } from "../../../core/client";

  const RELAY_LABELS: Record<RelayState, string> = {
    connected: "Connected",
    connecting: "Connecting…",
    offline: "Offline",
  };

  /** A short git commit as `git log --format=%h` prints it. A build that is
   *  anything else (none outside git) is not one this page can compare. */
  const SHORT_SHA = /^[0-9a-f]{7,12}$/;

  /**
   * Whether two builds are both known commits and not the same one. Git
   * abbreviates to as many characters as a repository needs, so one id being a
   * prefix of the other is the same commit.
   */
  function differentBuilds(app: string | undefined, host: string | undefined): boolean {
    if (app === undefined || host === undefined) return false;
    if (!SHORT_SHA.test(app) || !SHORT_SHA.test(host)) return false;
    return !app.startsWith(host) && !host.startsWith(app);
  }

  /** One line under Connection: the relay link or a machine. */
  interface ConnectionLine {
    key: string;
    value: string;
    online: boolean;
    /** Epoch ms a machine was last seen; set only for a machine not online. */
    lastSeen?: number;
    /** The host-agent's build and version, when it reports either. */
    build?: string;
    /** Says the agent's build is not this app's. */
    note?: string;
  }
</script>

<script lang="ts">
  // Settings > About: which build this is, the way to how this browser's data
  // is protected, the link to the relay and to each paired machine, and the
  // updates this browser took. The connection lines follow ctx, so they stay
  // live while the page is open.
  import { Button, KeyValueList, formatDateTime } from "@mystravil/hardpoint";
  import { timeAgo } from "../../../core/time-format";
  import { timeFormatReader } from "../../date-time";
  import type { WorkspaceContext } from "../workspace-context";

  interface Props {
    ctx: WorkspaceContext;
    /** Opens "How your data is protected". */
    onabout: () => void;
  }

  let { ctx, onabout }: Props = $props();

  const build = $derived(ctx.handlers.build);
  // Settings mounts this section on open, so the history is read once per open.
  const history = $derived(
    (build?.updates() ?? []).map(({ sha, at }) => ({ sha, at, iso: new Date(at).toISOString() })),
  );
  /** Settings > Appearance > Date and time: a change there redraws the dates here. */
  const timeFormat = $derived(timeFormatReader(ctx.handlers.appearance));

  /**
   * The relay link and each machine. A machine counts as online only while
   * the relay link is up: the tree keeps the last machine list through a drop.
   */
  const lines = $derived.by((): ConnectionLine[] => {
    const handlers = ctx.handlers;
    const relay = handlers.relayState?.();
    const out: ConnectionLine[] = [];
    if (relay !== undefined) {
      out.push({ key: "Relay", value: RELAY_LABELS[relay], online: relay === "connected" });
    }
    const reachable = relay === undefined || relay === "connected";
    const placed = new Set<string>();
    const place = (machineId: string, label: string, online: boolean): void => {
      placed.add(machineId);
      const lastSeen = online ? undefined : handlers.machineLastSeen?.(machineId);
      const host = handlers.machineBuild?.(machineId);
      const facts = [
        host?.build === undefined ? undefined : `Build ${host.build}`,
        host?.version === undefined ? undefined : `v${host.version}`,
      ].filter((fact) => fact !== undefined);
      // The agent build this app goes with, not the app's own commit: a docs
      // or web-only commit leaves the agent's code, and its build, as it was.
      const skewed = differentBuilds(handlers.build?.agent, host?.build);
      out.push({
        key: label,
        value: online
          ? "Online"
          : lastSeen === undefined
            ? "Not seen online on this device yet"
            : "Last seen ",
        online,
        ...(lastSeen === undefined ? {} : { lastSeen }),
        ...(facts.length === 0 ? {} : { build: facts.join(" · ") }),
        ...(skewed
          ? {
              note: `Build differs from this app. Run omp-remote install on ${label}, or reopen the app.`,
            }
          : {}),
      });
    };
    // Cached rows awaiting this load's snapshot, or kept for a machine the
    // relay no longer lists, do not show a machine online.
    for (const machine of ctx.tree)
      place(machine.machineId, machine.label, reachable && !machine.stale && !machine.offline);
    // Paired here but not listed by the relay: offline.
    for (const [machineId, label] of handlers.pairedMachines?.() ?? [])
      if (!placed.has(machineId)) place(machineId, label, false);
    return out;
  });
  const hasMachines = $derived(lines.length > (ctx.handlers.relayState?.() === undefined ? 0 : 1));
</script>

{#if build}
  <p class="section-copy about-build">Build {build.id}</p>
{/if}
<Button variant="secondary" class="settings-link" onclick={onabout}>How your data is protected</Button>
<h4 class="settings-subtitle" id="about-connection">Connection</h4>
<p class="section-copy">Last seen is when this device last saw a machine online.</p>
{#if lines.length > 0}
  <KeyValueList items={lines} aria-labelledby="about-connection">
    {#snippet value(line)}
      <span class={["about-status", line.online && "is-online"]}>{line.value}</span>{#if line.lastSeen !== undefined}<time
          datetime={new Date(line.lastSeen).toISOString()}
          title={formatDateTime(line.lastSeen, { preference: timeFormat(), shape: "full" })}
          >{timeAgo(line.lastSeen, Date.now())}</time
        >{/if}{#if line.build}<span class="about-detail">{line.build}</span>{/if}{#if line.note}<span
          class="about-detail">{line.note}</span
        >{/if}
    {/snippet}
  </KeyValueList>
{/if}
{#if !hasMachines}
  <p class="field-hint">No machines yet.</p>
{/if}
<h4 class="settings-subtitle" id="about-updates">Recent updates</h4>
<p class="section-copy">Builds this browser updated to, newest first.</p>
{#if history.length > 0}
  <ol class="about-updates" aria-labelledby="about-updates">
    {#each history as update (update.sha + update.iso)}
      <li class="about-update">
        <span class="about-update-build">{update.sha}</span>
        <time class="about-update-time" datetime={update.iso}
          >{formatDateTime(update.at, { preference: timeFormat(), shape: "full" })}</time
        >
      </li>
    {/each}
  </ol>
{:else}
  <p class="field-hint">No updates recorded in this browser yet.</p>
{/if}

<style>
  .settings-subtitle {
    margin-top: var(--space-6);
  }
  .about-status.is-online::before {
    content: "";
    display: inline-block;
    width: 7px;
    height: 7px;
    margin-right: 7px;
    vertical-align: 0.05em;
    background: var(--ok);
  }
  .about-detail {
    display: block;
    color: var(--muted);
  }
  .about-updates {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .about-update {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: var(--space-1) var(--space-4);
    padding: var(--space-2) 0;
  }
  .about-update + .about-update {
    border-top: 1px solid var(--border);
  }
  .about-update-build {
    font-family: var(--mono);
  }
  .about-update-time {
    color: var(--muted);
  }
</style>
