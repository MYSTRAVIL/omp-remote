<script lang="ts">
  import { type DateTimePreference, Dialog } from "@mystravil/hardpoint";
  // The session's agents as a tree (by parent): each with its status, what
  // it does now and how long it has run. A subagent with a transcript opens
  // it in the session's place (`AgentView.svelte`), and the tree closes.
  // Read-only: nothing here stops or talks to an agent.
  import type { AgentRow } from "@omp-remote/protocol";
  import type { DialogState } from "../dialogs/dialog-state.svelte";
  import { agentActivityText } from "../session-status";
  import type { AgentViewState } from "./agent-view.svelte";
  import { agentStatusText, agentTree, elapsedText } from "./running-work";

  interface Props {
    dialog: DialogState;
    agents: readonly AgentRow[];
    /** Off screen: times stop ticking (`JobsStrip` closes the tree). */
    visible: boolean;
    /** Where a subagent picked here shows its transcript. */
    agentView: AgentViewState;
    /** Settings > Appearance > Date and time, for when a retry goes. */
    timeFormat: DateTimePreference;
  }

  let { dialog, agents, visible, agentView, timeFormat }: Props = $props();

  const tree = $derived(agentTree(agents));

  // Times tick once a second while the tree shows a running agent.
  let now = $state(Date.now());
  const ticking = $derived(visible && dialog.open && agents.some((a) => a.status === "running"));
  $effect(() => {
    if (!ticking) return;
    now = Date.now();
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  /** The subagent's view takes the tree's place and its focus. */
  function openAgent(agent: AgentRow): void {
    agentView.show(agent.id);
    dialog.close();
  }

  function elapsed(agent: AgentRow): string {
    const end = agent.status === "running" ? now : agent.lastActivity;
    return elapsedText(end - agent.createdAt);
  }
</script>

{#snippet agentLine(agent: AgentRow)}
  {@const activity = agentActivityText(agent, timeFormat, now)}
  <span class="agent-head">
    <span class="agent-name">{agent.kind === "main" ? "Main agent" : agent.name}</span>
    {#if agent.type}
      <span class="agent-type hp-mono">{agent.type}</span>
    {/if}
    <span class="agent-time hp-mono hp-num">{elapsed(agent)}</span>
  </span>
  <span class="agent-line">
    <span class={["agent-status hp-label", `is-${agent.status === "running" ? agent.status : (agent.outcome ?? agent.status)}`]}
      >{agentStatusText(agent)}</span
    >
    {#if activity}
      <span class="agent-activity">{activity}</span>
    {/if}
  </span>
{/snippet}

<Dialog
  bind:open={dialog.open}
  title="Agents"
  closeLabel="Close agents"
  onCloseAutoFocus={(event: Event) => {
    if (agentView.open) event.preventDefault();
  }}
>
  <ul class="agents" aria-label="Agents of this session">
    {#each tree as { agent, depth } (agent.id)}
      <li class="agent-item" style:--depth={depth}>
        {#if agent.kind === "sub" && agent.hasTranscript}
          <button type="button" class="agent" onclick={() => openAgent(agent)}>
            {@render agentLine(agent)}
          </button>
        {:else}
          <div class="agent">{@render agentLine(agent)}</div>
        {/if}
      </li>
    {/each}
  </ul>
  <p class="agents-note hp-caption">Read only: agents can't be stopped or messaged from here.</p>
</Dialog>

<style>
  .agents {
    display: grid;
    gap: var(--space-1);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  /* Each level of the tree steps in, with a rule down its side. */
  .agent-item {
    padding-left: calc(var(--depth, 0) * var(--space-4));
  }
  .agent {
    display: grid;
    gap: 2px;
    box-sizing: border-box;
    width: 100%;
    min-height: 44px;
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border: 0;
    border-left: 1px solid var(--border);
    background: transparent;
    color: var(--text);
    font: inherit;
    text-align: left;
  }
  button.agent {
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  @media (hover: hover) and (pointer: fine) {
    button.agent:hover {
      background: var(--surface-hover);
    }
  }
  button.agent:active {
    background: var(--surface-raised);
  }
  .agent-head,
  .agent-line {
    display: flex;
    gap: var(--space-2);
    align-items: baseline;
    min-width: 0;
  }
  .agent-name,
  .agent-type {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .agent-type {
    color: var(--muted);
    font-size: var(--type-label);
  }
  .agent-time {
    flex: none;
    margin-left: auto;
    color: var(--muted);
    font-size: var(--type-label);
  }
  .agent-status {
    flex: none;
    color: var(--muted);
  }
  .agent-status.is-idle {
    color: var(--ok);
  }
  .agent-status.is-failed {
    color: var(--danger);
  }
  .agent-activity {
    min-width: 0;
    overflow: hidden;
    color: var(--muted);
    font-size: var(--type-caption);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .agents-note {
    margin: var(--space-4) 0 0;
    color: var(--muted);
  }
</style>
