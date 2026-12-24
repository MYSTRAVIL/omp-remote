import type { Loadable } from "@mystravil/hardpoint";
import {
  type ReplayStartFrame,
  type SessionMeta,
  worktreeFromPath,
} from "@omp-remote/protocol";
import type { MachineCatalog } from "./machine-catalogs";

/** Where a machine's host-agent can open a spawned session, and which it uses
 *  unless asked (its `replayStart`); absent from an agent that predates it. */
export type SpawnTargets = NonNullable<ReplayStartFrame["spawnTargets"]>;

/** A machine's current session list, tagged with its display label. */
export interface MachineSessions {
  machineId: string;
  /** Human-facing name — the host-agent's enrolled label (machineId in v1). */
  label: string;
  /** Sessions that ended lately (see `RecentlyEnded`), newest first. */
  ended?: EndedNode[];
  sessions: SessionMeta[];
  /**
   * The machine's model catalog: this device's last-known copy (`stale`
   * until the machine confirms it this load), none (`undefined`) once it
   * confirmed it has none, or pending while neither is known.
   */
  catalog?: Loadable<MachineCatalog | undefined>;
  /** Where the machine can open a new session; see {@link SpawnTargets}. */
  spawnTargets?: SpawnTargets;
  /**
   * Each project heading's own directory on the machine (heading name →
   * path), from its agent's last `projectIcons`: the main checkout of a linked
   * worktree, else the folder the heading names. A name two directories share
   * has none. Absent from an agent that sends no `projectIcons`.
   */
  projectRoots?: ReadonlyMap<string, string>;
  /** What the machine's agent supports beyond the original protocol
   *  (`ReplayStartFrame.features`); absent when it names nothing. */
  features?: ReadonlySet<string>;
  /** Rows are the device's cached last list, awaiting this load's live snapshot. */
  stale?: true;
  /**
   * Rows await a live snapshot (cached, just listed or back online, or the
   * relay link lost or being checked): the list shows the machine as syncing,
   * never "0 sessions" or "No live sessions".
   */
  syncing?: true;
  /** The relay's live machine list no longer carries it: rows are its last known list. */
  offline?: true;
  /** Offline only because it was just paired: it is expected to report in
   *  (see `AppStore.setConnecting`). */
  connecting?: true;
  /**
   * Its host-agent could not open this device's lines: it no longer trusts
   * this device, so this device has to pair with it again (see
   * `AppStore.markUnpaired`). No snapshot is coming, so it is not syncing.
   */
  unpaired?: true;
  /**
   * Its host-agent is sending a replay (between `replayStart` and `replayEnd`):
   * the session transcripts it holds are still arriving, though the list is in.
   */
  replaying?: true;
}

export interface SessionNode {
  session: SessionMeta;
}
/** A session that ended lately: its last meta, when (epoch ms), and whether
 *  omp died with its run open (`ByeFrame.unexpected`). */
export interface EndedNode {
  session: SessionMeta;
  endedAt: number;
  unexpected?: true;
}

export interface ProjectNode {
  /** The project name; for the pinned block, {@link PINNED_PROJECT}. */
  project: string;
  sessions: SessionMeta[];
  /**
   * The machine's pinned block: sessions pinned on this device, whatever
   * their project. Always its machine's first group when present.
   */
  pinned?: true;
  /**
   * The project's own directory on its machine (the main checkout, never a
   * worktree one of its rows runs in), when its agent named exactly one.
   * Never set on the pinned block.
   */
  root?: string;
}

/** The `project` of a machine's pinned block (a project may share the name;
 *  tell them apart by {@link ProjectNode.pinned}). */
export const PINNED_PROJECT = "Pinned";

/** This device's pin and name for a session, looked up per machine. */
export type SessionPrefLookup = (
  machineId: string,
  sessionId: string,
) => { pinned?: true; name?: string } | undefined;
export interface MachineNode {
  machineId: string;
  /** Display name: the name given on this device, else the machine's label. */
  label: string;
  projects: ProjectNode[];
  /** The machine's model catalog; see {@link MachineSessions.catalog}. Absent
   *  from a tree the store did not draw: no catalog. */
  catalog?: Loadable<MachineCatalog | undefined>;
  /** Where the machine can open a new session; absent when its agent does not say. */
  spawnTargets?: SpawnTargets;
  /** What its agent supports; see {@link MachineSessions.features}. */
  features?: ReadonlySet<string>;
  /** Rows are the device's cached last list, awaiting this load's live snapshot. */
  stale?: true;
  /** Rows await a live snapshot; see {@link MachineSessions.syncing}. */
  syncing?: true;
  /** The relay's live machine list no longer carries it: rows are its last known list. */
  offline?: true;
  /** Just paired, not heard from yet; see {@link MachineSessions.connecting}. */
  connecting?: true;
  /** This phone has to pair with it again; see {@link MachineSessions.unpaired}. */
  unpaired?: true;
  /** Its transcripts are still arriving; see {@link MachineSessions.replaying}. */
  replaying?: true;
  /** Sessions that ended lately on this machine, newest first; absent when none. */
  ended?: EndedNode[];
}

/**
 * Assemble the phone's **machine → project → session** tree from each machine's
 * session list. Sort is total and stable: machine label, then project
 * name, then session `startedAt`, with the session `id` as the final tie-break so
 * two sessions started in the same millisecond keep a deterministic order.
 *
 * `prefs` gives this device's pins and names: a pinned session moves out of
 * its project into the machine's pinned block (first, same order rule), and a
 * name replaces the session's title.
 */
export function assembleTree(
  machines: MachineSessions[],
  prefs?: SessionPrefLookup,
): MachineNode[] {
  return [...machines]
    .sort((a, b) => cmp(a.label, b.label) || cmp(a.machineId, b.machineId))
    .map((m) => ({
      machineId: m.machineId,
      label: m.label,
      projects: groupProjects(m.machineId, m.sessions, prefs, m.projectRoots),
      ...(m.catalog ? { catalog: m.catalog } : {}),
      ...(m.spawnTargets ? { spawnTargets: m.spawnTargets } : {}),
      ...(m.features ? { features: m.features } : {}),
      ...(m.stale ? { stale: m.stale } : {}),
      ...(m.syncing ? { syncing: m.syncing } : {}),
      ...(m.offline ? { offline: m.offline } : {}),
      ...(m.connecting ? { connecting: m.connecting } : {}),
      ...(m.unpaired ? { unpaired: m.unpaired } : {}),
      ...(m.replaying ? { replaying: m.replaying } : {}),
      ...(m.ended !== undefined && m.ended.length > 0
        ? {
            ended: m.ended.map((node) => {
              const name = prefs?.(m.machineId, node.session.id)?.name;
              const session = withWorktree(node.session);
              return {
                ...node,
                session: name ? { ...session, title: name } : session,
              };
            }),
          }
        : {}),
    }));
}

/** Live sessions in the tree, the ones the filter box counts. */
export function liveSessionCount(tree: readonly MachineNode[]): number {
  let total = 0;
  for (const machine of tree)
    for (const project of machine.projects) total += project.sessions.length;
  return total;
}

/**
 * The session with its repo and worktree filled in from a `<repo>/.worktrees/<name>`
 * working directory when its host did not send them (a host older than
 * `SessionMeta.repo`). A session the host placed, or one outside a worktree
 * path, comes back as it is.
 */
export function withWorktree(session: SessionMeta): SessionMeta {
  if (session.repo !== undefined) return session;
  const names = worktreeFromPath(session.cwd);
  return names === undefined ? session : { ...session, ...names };
}

/** The header a session is listed under: its repo (every worktree of it together), else its project. */
export function sessionGroup(session: SessionMeta): string {
  return session.repo ?? session.project;
}

/** Whether a session matches the filter words: its title, project, repo, worktree, or the machine's name. */
function matches(
  session: SessionMeta,
  machineLabel: string,
  words: readonly string[],
): boolean {
  const haystack =
    `${session.title} ${session.project} ${session.repo ?? ""} ${session.worktree ?? ""} ${machineLabel}`.toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * The tree narrowed to what `query` finds: sessions whose title, project,
 * worktree or machine name holds every word of it, ignoring case. A machine with none
 * left drops out, offline or not. A blank query changes nothing.
 */
export function filterTree(
  tree: readonly MachineNode[],
  query: string,
): MachineNode[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...tree];
  const found: MachineNode[] = [];
  for (const machine of tree) {
    const projects: ProjectNode[] = [];
    for (const project of machine.projects) {
      const sessions = project.sessions.filter((session) =>
        matches(session, machine.label, words),
      );
      if (sessions.length > 0) projects.push({ ...project, sessions });
    }
    const ended = (machine.ended ?? []).filter((node) =>
      matches(node.session, machine.label, words),
    );
    if (projects.length === 0 && ended.length === 0) continue;
    found.push({ ...machine, projects, ended });
  }
  return found;
}

function groupProjects(
  machineId: string,
  sessions: SessionMeta[],
  prefs: SessionPrefLookup | undefined,
  roots: ReadonlyMap<string, string> | undefined,
): ProjectNode[] {
  const pinned: SessionMeta[] = [];
  const byProject = new Map<string, SessionMeta[]>();
  for (const listed of sessions) {
    const pref = prefs?.(machineId, listed.id);
    const placed = withWorktree(listed);
    const s = pref?.name ? { ...placed, title: pref.name } : placed;
    if (pref?.pinned) {
      pinned.push(s);
      continue;
    }
    const group = sessionGroup(s);
    const bucket = byProject.get(group);
    if (bucket) bucket.push(s);
    else byProject.set(group, [s]);
  }
  const projects: ProjectNode[] = [...byProject.entries()]
    .sort(([a], [b]) => cmp(a, b))
    .map(([project, group]): ProjectNode => {
      const root = roots?.get(project);
      const sessions = group.sort(byStart);
      return root === undefined
        ? { project, sessions }
        : { project, sessions, root };
    });
  if (pinned.length === 0) return projects;
  return [
    { project: PINNED_PROJECT, sessions: pinned.sort(byStart), pinned: true },
    ...projects,
  ];
}

function byStart(a: SessionMeta, b: SessionMeta): number {
  return a.startedAt - b.startedAt || cmp(a.id, b.id);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
