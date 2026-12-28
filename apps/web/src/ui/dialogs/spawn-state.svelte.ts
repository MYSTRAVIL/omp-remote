import {
  ApprovalMode,
  GOAL_OBJECTIVE_MAX,
  type ProjectIcon,
  type SessionMeta,
  SpawnTarget,
  SpawnThinkingLevel,
} from "@omp-remote/protocol";
import { SvelteMap } from "svelte/reactivity";
import type {
  KnownProject,
  LaunchPreferences,
} from "../../core/launch-preferences";
import { groupProjects, projectOrder } from "../../core/project-groups";
import { projectPath } from "../../core/project-path";
import type { MachineNode, SpawnTargets } from "../../core/session-tree";
import type { SpawnOptions, SpawnStart } from "../../core/spawn-frame";
import type { ControlHandlers } from "../handlers";
import { DialogState, type OverlayOpener } from "./dialog-state.svelte";
import type { EffortChoice } from "./launch-choices";
import type { ModelPick } from "./model-pick";
import type { ResumeChoice } from "./past-sessions";

/** New session's Start in: as usual, in plan mode, or on a goal. */
export type StartIn = "normal" | SpawnStart["mode"];

/** Where a new session starts on one machine; kept per machine while the tab lives. */
class DirectoryDraft {
  /** The chosen remembered project; empty when Custom directory is chosen. */
  projectCwd = $state("");
  /** What was typed as the custom directory. */
  cwd = $state("");

  constructor(projectCwd: string, cwd: string) {
    this.projectCwd = projectCwd;
    this.cwd = cwd;
  }
}

/**
 * New session's form: what `SpawnDialog.svelte` draws and what Start sends.
 * It lives as long as the workspace, so each machine keeps its directory
 * while the tab lives, and a start still being sent survives a closed
 * dialog. `WorkspaceDialogs` hands it every draw (`update`) and opens it
 * (`open`, `retry`); the dialog moves focus after each change it asks for.
 */
export class SpawnState {
  /** Gives an opened overlay its history entry: New session and its project list. */
  readonly overlay: OverlayOpener = (close) => this.#handlers.onOverlay(close);
  readonly dialog = new DialogState(this.overlay);
  readonly #launch: LaunchPreferences;
  #handlers: ControlHandlers;
  /** Bumped by every draw: Past sessions reads `history` again on each. */
  #draws = $state(0);
  #tree = $state.raw<readonly MachineNode[]>([]);
  #machineId = $state("");
  readonly #drafts = new SvelteMap<string, DirectoryDraft>();
  /** The model id typed or picked per machine while the dialog is open. */
  readonly #modelDrafts = new Map<string, string>();
  /** The chosen machine's remembered projects, read again on every change. */
  #projects = $state.raw<readonly KnownProject[]>([]);
  #model = $state("");
  #effort = $state<EffortChoice>("");
  #approval = $state<ApprovalMode>("always-ask");
  /** What the user picked in Open in since the dialog opened or the machine
   *  changed; undefined leaves it at the machine's default. */
  #openInPick = $state<SpawnTarget | undefined>();
  /** The stored session Start reopens instead of starting a new one. */
  #resume = $state.raw<ResumeChoice | undefined>();
  /** The resume last sent from this dialog, which Try again names again. */
  #lastResume: ResumeChoice | undefined;
  #spawning = $state(false);
  /** How a new session starts: as usual, in plan mode, or on a goal. */
  #startIn = $state<StartIn>("normal");
  /** The goal's objective, while Start in is Goal. */
  #objective = $state("");
  #status = $state("");
  /** New session opens with its project list showing; see {@link openProject}. */
  #listProjects = false;
  #machine = $derived(
    this.#tree.find((machine) => machine.machineId === this.#machineId),
  );
  #draft = $derived(this.#drafts.get(this.#machineId));

  constructor(launch: LaunchPreferences, handlers: ControlHandlers) {
    this.#launch = launch;
    this.#handlers = handlers;
  }

  get tree(): readonly MachineNode[] {
    return this.#tree;
  }

  /** The machine Start runs on; "" before New session first opens. */
  get machineId(): string {
    return this.#machineId;
  }

  /** The chosen machine, while the workspace lists it. */
  get machine(): MachineNode | undefined {
    return this.#machine;
  }

  get projects(): readonly KnownProject[] {
    return this.#projects;
  }

  /** The chosen remembered project's path; "" while Custom directory is chosen. */
  get chosenProject(): string {
    return this.#draft?.projectCwd ?? "";
  }

  /** The custom directory as typed. */
  get typed(): string {
    return this.#draft?.cwd ?? "";
  }

  /** Where Start runs: the chosen remembered project, else the typed directory. */
  get chosenCwd(): string {
    const draft = this.#draft;
    return draft ? draft.projectCwd || projectPath(draft.cwd.trim()) : "";
  }

  /** The model id field; "" for the host default. */
  get model(): string {
    return this.#model;
  }

  set model(value: string) {
    if (!this.#spawning) this.#model = value;
  }

  get effort(): EffortChoice {
    return this.#effort;
  }

  get approval(): ApprovalMode {
    return this.#approval;
  }

  get resume(): ResumeChoice | undefined {
    return this.#resume;
  }

  /** A start is being sent: every control is off. */
  get spawning(): boolean {
    return this.#spawning;
  }

  /** Where the chosen machine can open a session; undefined when its agent does
   *  not say, which hides Open in and keeps `openIn` out of the spawn. */
  get spawnTargets(): SpawnTargets | undefined {
    return this.#machine?.spawnTargets;
  }

  /**
   * Where Start opens the session: the pick, else the machine's default; never
   * a target the machine cannot open in (Terminal then). Undefined without
   * `spawnTargets`.
   */
  get openIn(): SpawnTarget | undefined {
    const targets = this.spawnTargets;
    if (targets === undefined) return undefined;
    const wanted = this.#openInPick ?? targets.default;
    return targets.available.includes(wanted) ? wanted : "terminal";
  }

  /** The Open in dropdown's value; one the machine cannot open in is refused. */
  setOpenIn(value: string): void {
    const target = SpawnTarget.safeParse(value);
    if (
      !this.#spawning &&
      target.success &&
      this.spawnTargets?.available.includes(target.data)
    )
      this.#openInPick = target.data;
  }

  /** Start in shows only for a machine whose agent can start a new session
   *  in plan mode or on a goal (`spawnStart`), and never for a resume. */
  get startOffered(): boolean {
    return (
      this.#machine?.features?.has("spawnStart") === true &&
      this.#resume === undefined
    );
  }

  get startIn(): StartIn {
    return this.#startIn;
  }

  setStartIn(value: string): void {
    if (
      !this.#spawning &&
      (value === "normal" || value === "plan" || value === "goal")
    )
      this.#startIn = value;
  }

  get objective(): string {
    return this.#objective;
  }

  set objective(value: string) {
    if (!this.#spawning) this.#objective = value.slice(0, GOAL_OBJECTIVE_MAX);
  }

  /** How Start starts the new session (`SpawnFrame.start`); undefined as usual. */
  get startMode(): SpawnStart | undefined {
    if (!this.startOffered) return undefined;
    if (this.#startIn === "plan") return { mode: "plan" };
    const objective = this.#objective.trim();
    return this.#startIn === "goal" && objective !== ""
      ? { mode: "goal", objective }
      : undefined;
  }

  /** The status line: progress, a failed start, or what Hide or Remove did. */
  get status(): string {
    return this.#status;
  }

  /** The relay drops a spawn for a machine it does not list or that is
   *  offline; a goal start needs its objective. */
  get canStart(): boolean {
    return (
      !this.#spawning &&
      this.#machine !== undefined &&
      this.#machine.offline !== true &&
      !(
        this.startOffered &&
        this.#startIn === "goal" &&
        this.#objective.trim() === ""
      )
    );
  }

  /**
   * Past sessions' answers (`ControlHandlers.history`). Read again on every
   * draw, which is how an answer that landed since reaches the list.
   */
  get history(): ControlHandlers["history"] {
    void this.#draws;
    return this.#handlers.history;
  }

  get schedule(): ControlHandlers["schedule"] {
    return this.#handlers.schedule;
  }

  get now(): ControlHandlers["now"] {
    return this.#handlers.now;
  }

  /** The icon of the project the chosen machine lists under `name`
   *  (`ControlHandlers.projectIcon`), read again on every draw. */
  projectIcon(name: string): ProjectIcon | undefined {
    void this.#draws;
    return this.#handlers.projectIcon?.(this.#machineId, name);
  }

  /** Whether New session opens with its project list showing: it was opened
   *  from a project heading whose machine named no directory for it. */
  get listProjects(): boolean {
    return this.#listProjects;
  }

  update(tree: readonly MachineNode[], handlers: ControlHandlers): void {
    this.#tree = tree;
    this.#handlers = handlers;
    this.#draws += 1;
    this.#sync();
  }

  /**
   * Open New session. Opened without a machine: the saved default while it
   * is online, else the machine chosen last while online, else the first
   * online one. An offline machine is still chosen when no machine is
   * online, or when asked for. Opening it while it is open, or while a start
   * is being sent, only shows it.
   */
  open(machineId?: string, session?: SessionMeta): void {
    if (this.dialog.open || this.#spawning) {
      this.dialog.show();
      return;
    }
    const preferred = this.#launch.defaultMachine;
    const online = this.#tree
      .filter((machine) => machine.offline !== true)
      .map((machine) => machine.machineId);
    const target =
      machineId ??
      (preferred !== undefined && online.includes(preferred)
        ? preferred
        : online.includes(this.#machineId)
          ? this.#machineId
          : (online[0] ?? this.#tree[0]?.machineId));
    if (!target || !this.#tree.some((machine) => machine.machineId === target))
      return;
    // Every open starts each machine's model at its saved default ("" for the
    // host's), so nothing typed into a cancelled form carries over. From a
    // session, the form then takes that session's directory and model;
    // otherwise each machine's default project. Start starts a new session.
    this.#modelDrafts.clear();
    this.#resume = undefined;
    this.#listProjects = false;
    this.#openInPick = undefined;
    this.#model = this.#launch.defaultModel(this.#machineId);
    if (!session) this.#startFromDefaultProjects();
    this.#selectMachine(target, session && projectPath(session.cwd));
    // Its catalog id when its host gave one: the id alone can name a model
    // of another provider.
    if (session) this.#model = session.modelId ?? session.model;
    this.#effort = this.#launch.defaultEffort ?? "";
    this.#approval = this.#launch.approvalMode;
    this.#startIn = "normal";
    this.#objective = "";
    this.#status = "";
    this.dialog.show();
  }

  /**
   * Open New session from a project heading's +, on `machineId` with its
   * default model: in `root`, the project's own directory, so Start is one
   * tap away. Without a `root` (an agent that names none) it opens with the
   * project list showing. Opening it while it is open, or while a start is
   * being sent, only shows it.
   */
  openProject(machineId: string, root: string | undefined): void {
    const fresh = !this.dialog.open && !this.#spawning;
    this.open(machineId);
    if (!fresh || !this.dialog.open || this.#machineId !== machineId) return;
    if (root === undefined) this.#listProjects = true;
    else this.#chooseDirectory(machineId, projectPath(root));
    this.#sync();
  }

  /**
   * Open New session again with the choices of a spawn that failed: machine,
   * project or typed path, model, effort, approval mode and, for a resume, the
   * session. When its machine is no longer listed it opens as `open` does.
   */
  retry(machineId: string, opts: SpawnOptions): void {
    this.open(machineId);
    if (this.#machineId !== machineId) return;
    const { model, thinkingLevel, approvalMode, resume, openIn, start } = opts;
    const cwd = projectPath(opts.cwd);
    this.#openInPick = openIn;
    this.#startIn = start?.mode ?? "normal";
    this.#objective = start?.mode === "goal" ? start.objective : "";
    this.#chooseDirectory(machineId, cwd);
    // Past sessions named the session as the dialog last sent it; a session
    // continued from the list has only its id.
    const named = this.#lastResume;
    this.#resume =
      resume === undefined
        ? undefined
        : named?.sessionId === resume
          ? named
          : {
              machineId,
              cwd,
              sessionId: resume,
              title: resume.slice(0, 8),
              ago: "earlier",
            };
    this.#model = model ?? "";
    this.#effort = thinkingLevel ?? "";
    this.#approval = approvalMode;
    this.#sync();
  }

  selectMachine(machineId: string): void {
    this.#selectMachine(machineId);
  }

  /** Choose a remembered project by its path, or Custom directory with "". */
  chooseProject(projectCwd: string): void {
    const draft = this.#drafts.get(this.#machineId);
    if (this.#spawning || !draft) return;
    // Custom starts from the last chosen project's path, ready to edit.
    if (!projectCwd && !draft.cwd) draft.cwd = draft.projectCwd;
    draft.projectCwd = projectCwd;
    this.#sync();
  }

  /** The custom directory was typed. */
  setCwd(cwd: string): void {
    const draft = this.#drafts.get(this.#machineId);
    if (this.#spawning || !draft) return;
    draft.cwd = cwd;
    this.#sync();
  }

  /**
   * Manage's Hide or Remove on a project row. Returns the row that took its
   * place in the list, if one is left.
   */
  dropProject(
    project: KnownProject,
    action: "hide" | "remove",
  ): KnownProject | undefined {
    const machineId = this.#machineId;
    if (this.#spawning) return undefined;
    const listed = (): KnownProject[] =>
      projectOrder(groupProjects(this.#launch.projectsFor(machineId)));
    const index = listed().findIndex((item) => item.cwd === project.cwd);
    if (action === "hide") this.#launch.hideProject(machineId, project.cwd);
    else this.#launch.removeProject(machineId, project.cwd);
    // The status line stays in view wherever the row was.
    this.#status =
      action === "hide"
        ? `${project.project} is hidden. Unhide it in Settings > Projects.`
        : `${project.project} was removed from this device's list. It comes back only if you start a new session in that directory.`;
    this.#sync();
    const remaining = listed();
    return remaining[Math.min(index, remaining.length - 1)];
  }

  /** A Past sessions row was tapped: Start reopens it, in the row's own folder. */
  resumeFrom(choice: ResumeChoice): void {
    if (this.#spawning) return;
    const cwd = projectPath(choice.cwd);
    this.#resume = { ...choice, cwd };
    if (cwd !== this.chosenCwd) this.#chooseDirectory(choice.machineId, cwd);
    this.#sync();
  }

  /** Start new instead: Start starts a new session again. */
  cancelResume(): void {
    this.#resume = undefined;
  }

  pickModel(pick: ModelPick): void {
    if (this.#spawning) return;
    switch (pick.kind) {
      case "default":
        this.#model = "";
        break;
      case "role": {
        this.#model = pick.role.modelId;
        // A role carries its own effort: start there when omp accepts that level.
        const effort = SpawnThinkingLevel.safeParse(pick.role.effort);
        if (effort.success) this.#effort = effort.data;
        break;
      }
      case "model":
        this.#model = pick.model.id;
        break;
      case "effort":
        // Not offered here.
        break;
    }
  }

  /** The Effort dropdown's value: "" for omp's default, or a level omp accepts. */
  setEffort(value: string): void {
    if (value === "") {
      this.#effort = "";
      return;
    }
    const level = SpawnThinkingLevel.safeParse(value);
    if (level.success) this.#effort = level.data;
  }

  /** The Approval mode dropdown's value. */
  setApproval(value: string): void {
    const mode = ApprovalMode.safeParse(value);
    if (mode.success) this.#approval = mode.data;
  }

  /** Send the start; on success New session closes, otherwise the status says why. */
  async start(): Promise<void> {
    const machineId = this.#machineId;
    const draft = this.#drafts.get(machineId);
    const cwd = this.chosenCwd;
    if (!this.canStart || !cwd) return;
    const approvalMode = this.#approval;
    const thinkingLevel = this.#effort || undefined;
    const resume = this.#resume?.sessionId;
    const openIn = this.openIn;
    // A resume sends no model: omp restores the stored session's own.
    const opts: SpawnOptions =
      resume === undefined
        ? {
            cwd,
            model: this.#model.trim() || undefined,
            thinkingLevel,
            approvalMode,
          }
        : { cwd, thinkingLevel, approvalMode, resume };
    if (openIn !== undefined) opts.openIn = openIn;
    const start = resume === undefined ? this.startMode : undefined;
    if (start !== undefined) opts.start = start;
    const spawn = this.#handlers.onSpawn;
    this.#spawning = true;
    this.#status = resume === undefined ? "Starting…" : "Resuming…";
    try {
      const sent = await spawn(machineId, opts);
      if (sent) {
        this.#launch.rememberProject(machineId, cwd);
        // A custom directory is a remembered project now: offer it as one.
        if (
          draft &&
          this.#launch
            .projectsFor(machineId)
            .some((project) => project.cwd === cwd)
        ) {
          draft.projectCwd = cwd;
          draft.cwd = "";
        }
        this.#lastResume = this.#resume ?? this.#lastResume;
        this.#resume = undefined;
        this.#sync();
        this.#status = "";
        this.dialog.close();
      } else {
        this.#status =
          "Not started. Your settings are still here. Check the connection and try again.";
      }
    } catch {
      this.#status =
        "Could not start a session. Your settings are still here; try again.";
    } finally {
      this.#spawning = false;
    }
  }

  /**
   * Each machine's project starts at its default project when it has one; a
   * machine without a default project keeps the one this tab last chose.
   */
  #startFromDefaultProjects(): void {
    for (const [machineId, draft] of this.#drafts) {
      const project = this.#launch.defaultProject(machineId);
      if (project !== undefined) draft.projectCwd = project;
    }
  }

  #selectMachine(machineId: string, initialCwd?: string): void {
    if (
      this.#spawning ||
      !this.#tree.some((machine) => machine.machineId === machineId)
    )
      return;
    const previous = this.#machineId;
    const changed = machineId !== previous;
    this.#machineId = machineId;
    if (changed) {
      // A model id picked from one machine's catalog may not exist on another.
      if (previous) this.#modelDrafts.set(previous, this.#model);
      this.#model =
        this.#modelDrafts.get(machineId) ??
        this.#launch.defaultModel(machineId);
      // Each machine starts at its own default place to open.
      this.#openInPick = undefined;
      this.#status = "";
    }
    if (!this.#drafts.has(machineId)) {
      const projects = this.#launch.projectsFor(machineId);
      const cwd =
        initialCwd ??
        this.#launch.defaultProject(machineId) ??
        // The first main checkout in the list, rather than one of its worktrees.
        groupProjects(projects).find((group) => group.checkouts.length > 0)
          ?.checkouts[0]?.cwd ??
        projects[0]?.cwd ??
        "";
      const known = projects.some((project) => project.cwd === cwd);
      this.#drafts.set(
        machineId,
        new DirectoryDraft(known ? cwd : "", known ? "" : cwd),
      );
    }
    this.#sync();
  }

  /** Make `cwd` the directory Start runs in: its remembered project when it is
   *  one, else the typed directory. */
  #chooseDirectory(machineId: string, cwd: string): void {
    const draft = this.#drafts.get(machineId);
    if (!draft) return;
    const known = this.#launch
      .projectsFor(machineId)
      .some((project) => project.cwd === cwd);
    draft.projectCwd = known ? cwd : "";
    draft.cwd = known ? "" : cwd;
  }

  /**
   * Read the chosen machine's projects again. A chosen project that left the
   * list (hidden or removed) stays chosen as a custom directory, so where the
   * session starts never changes silently. A resume belongs to the machine
   * and directory it was chosen for, so choosing another leaves it.
   */
  #sync(): void {
    const projects = this.#launch.projectsFor(this.#machineId);
    this.#projects = projects;
    const draft = this.#drafts.get(this.#machineId);
    if (
      draft?.projectCwd &&
      !projects.some((project) => project.cwd === draft.projectCwd)
    ) {
      draft.cwd = draft.projectCwd;
      draft.projectCwd = "";
    }
    const resume = this.#resume;
    if (
      resume !== undefined &&
      (resume.machineId !== this.#machineId || resume.cwd !== this.chosenCwd)
    )
      this.#resume = undefined;
  }
}
