// A copy from the omp-orbs project, which keeps this folder equal in omp-remote and llm-fleet-wallpaper.
// Which state an agent is in. Each app reads the facts from its own data; the rules are the same.

export const ACTIVITIES = ['thinking', 'searching', 'running', 'composing', 'waiting', 'paused', 'question', 'approval', 'idle'] as const;
export type Activity = (typeof ACTIVITIES)[number];

/** What a tool call shows as. */
export type ToolActivity = Extract<Activity, 'searching' | 'composing' | 'running'>;

/** What is known of an agent now. An absent fact counts as false. */
export interface AgentFacts {
  /** omp works on the session: a turn, a compaction or the wait before a retry. */
  busy: boolean;
  /** What it waits on the user for. */
  needs?: 'question' | 'approval' | undefined;
  /** It waits for a retry or a usage limit. */
  stalled?: boolean | undefined;
  /** Sub-agents of its own run. A background shell is none: it runs on without the agent. */
  subagents?: boolean | undefined;
  /** The newest tool call that has not ended. `wait` and `ask` are none: see `waiting` and `needs`. */
  tool?: ToolActivity | undefined;
  /** It is in omp's `wait` tool. */
  waiting?: boolean | undefined;
  /** It streams reply text, or the contents of a file edit. */
  writing?: boolean | undefined;
  /** A tool call that ended a moment ago, so that a quick one can be seen at all. */
  lastTool?: ToolActivity | undefined;
}

/** The state to show: the first rule that fits. */
export function activityOf(facts: AgentFacts): Activity {
  if (facts.needs) return facts.needs;
  if (facts.stalled) return 'paused';
  if (!facts.busy) return facts.subagents ? 'waiting' : 'idle';
  if (facts.tool) return facts.tool;
  if (facts.waiting) return 'waiting';
  if (facts.writing) return 'composing';
  return facts.lastTool ?? 'thinking';
}

const TOOLS: ReadonlyMap<string, ToolActivity> = new Map([
  ['read', 'searching'],
  ['grep', 'searching'],
  ['glob', 'searching'],
  ['find', 'searching'],
  ['web_search', 'searching'],
  ['lsp', 'searching'],
  ['edit', 'composing'],
  ['write', 'composing'],
  ['ast_edit', 'composing'],
]);

/** What a call of omp's tool `name` shows as. A tool not listed runs something. */
export function toolActivity(name: string): ToolActivity {
  return TOOLS.get(name) ?? 'running';
}
