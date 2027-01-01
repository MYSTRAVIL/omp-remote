<script lang="ts">
  // An open session's message composer; the contract is in composer.ts.
  //
  // The text input is never drawn from state: its text lives in the element,
  // written only by typing, a recall, a restored draft or a finished send. A
  // streamed update changes the controls around it and never its text, caret
  // or focus. Attachments, the menus and the model sheet are the only parts
  // drawn from lists, each keyed by a stable id.
  import { Button, Menu, MenuCheckboxItem, MenuItem, MenuSeparator } from "@mystravil/hardpoint";
  import { GOAL_OBJECTIVE_MAX } from "@omp-remote/protocol";
  import { flushSync, onDestroy, onMount, untrack } from "svelte";
  import {
    canReadClipboard,
    clipboardFailure,
    clipboardPermission,
    readClipboardImages,
  } from "../../core/clipboard-image";
  import {
    type CommandItem,
    commandQuery,
    commandToken,
    filterCommands,
    sendRoute,
  } from "../../core/commands";
  import type { DraftKey } from "../../core/composer-drafts";
  import type { ComposerSendMode } from "../../core/composer-preferences";
  import { notesText } from "../../core/embed-notes";
  import { prepareImage } from "../../core/image-prep";
  import type { PromptCommand, SentImage } from "../../core/transcript";
  import { DialogState } from "../dialogs/dialog-state.svelte";
  import { tracker } from "../tracker.svelte";
  import CommandList from "./CommandList.svelte";
  import ComposerAttachments, { type AttachmentView } from "./ComposerAttachments.svelte";
  import ComposerChips from "./ComposerChips.svelte";
  import EmbedNotesBar from "./EmbedNotesBar.svelte";
  import ModeChips from "./ModeChips.svelte";
  import RecentPrompts from "./RecentPrompts.svelte";
  import {
    type AppCommandName,
    type AttachmentKind,
    CONTINUABLE_NOTICE,
    type ComposerProps,
    DRAFT_SAVE_DELAY_MS,
    ENDED_NOTICE,
    LONG_PRESS_MS,
    UNEXPECTED_CONTINUABLE_NOTICE,
    UNEXPECTED_NOTICE,
    UNREACHABLE_NOTICE,
    appCommands,
    attachmentKind,
    attachmentNoun,
    attachmentRefusal,
    isAppCommandName,
    notSent,
    uploadFailure,
  } from "./composer";

  let {
    sessionId,
    machineId,
    visible,
    ended,
    unexpected,
    unreachable,
    active,
    hostStatus,
    hostCompacting,
    moving,
    asking,
    refusal,
    catalog,
    model,
    fastMode,
    cache,
    context,
    controlErrors,
    stopError,
    controls,
    modes,
    modeChange,
    commands,
    actions,
    handlers,
    preferences,
    drafts,
    notes,
    recent,
  }: ComposerProps = $props();
  const uid = $props.id();
  const menuId = `${uid}-menu`;
  const commandListId = `${uid}-commands`;

  /** Every app action's name, for a sent draft to run whether or not the list offers it now. */
  const EVERY_APP_COMMAND = appCommands({
    active: true,
    plan: true,
    goal: true,
    planOn: false,
    goalOn: false,
    rename: true,
    end: true,
  });

  /** An attachment as the composer keeps it: the chip's view, and the upload in flight. */
  interface Attachment extends AttachmentView {
    status: AttachmentView["status"];
    progress: number;
    reason: string;
    retryable: boolean;
    file: File;
    url: string;
    resourceId?: string;
    /** Stops the upload in flight when the attachment is removed. */
    upload?: AbortController;
  }

  let input: HTMLTextAreaElement;
  /** The input's box in the composer: it holds its height while the input is measured. */
  let inputWrap: HTMLDivElement;
  let sendButton = $state<HTMLElement | null>(null);
  /** The send options menu's element, and the + menu's. */
  let menuNode = $state<HTMLElement | null>(null);
  let optionsNode = $state<HTMLElement | null>(null);
  let fileInput: HTMLInputElement;
  let mediaInput: HTMLInputElement;
  let cameraInput: HTMLInputElement;
  let chips = $state<ComposerChips>();
  let modeChips = $state<ModeChips>();
  /** The chips row, which scrolls sideways when its chips do not fit. */
  let chipsNode: HTMLElement | undefined;
  /** Chips hidden past the row's start or end: that edge fades. */
  let chipsMore = $state({ start: false, end: false });
  /** The model chip's width floor, in px (see `modelRoom`). */
  let modelMin = $state(0);

  /** The input's text as of its last change, for the controls; the element holds the truth. */
  let text = $state("");
  /** Bumped by every change to the input's text: a send clears only the text it sent. */
  let revision = 0;
  let sending = $state<"steer" | "followUp" | "aside" | undefined>();
  let interrupting = $state(false);
  let continuing = $state(false);
  /** A word about the last tap or send; "" says nothing. */
  let status = $state("");
  let attachments = $state<Attachment[]>([]);
  let attachSeq = 0;
  /** What Compact shows while it waits (ComposerChips). */
  let compacting = $state<string | undefined>();
  /** The default send mode and how many recent prompts this device has, read again by `refresh`. */
  let mode = $state<ComposerSendMode>("followUp");
  let recentCount = $state(0);
  /** The menus' Recent list: expanded, and what it lists (read as it expands). */
  let recentExpanded = $state(false);
  let recentPrompts = $state<readonly string[]>([]);
  /** Escape closed the command list for the draft's `/` token; typing past the `/` keeps it closed. */
  let commandDismissed = $state(false);
  /** The command list's highlighted row. */
  let commandIndex = $state(0);

  /** The send options alone, opened from Send: a long press, its arrow keys, or a tap with nothing to send. */
  const sendMenu = new DialogState(
    (close) => handlers.onOverlay(close),
    () => {
      longPressOpened = false;
      openFocus = undefined;
    },
  );
  /** The + menu: the attach entries, plan mode and the send options. */
  const optionsMenu = new DialogState((close) => handlers.onOverlay(close));

  const locked = $derived(ended || unreachable);
  /** A locked session says so on its own; reconnecting would not change that. */
  const refused = $derived(locked ? undefined : refusal);
  const continuable = $derived(ended && !unreachable && handlers.onContinue !== undefined);
  /** The session ended by omp's death, not by an exit. */
  const died = $derived(ended && unexpected && !unreachable);
  const endedNotice = $derived.by(() => {
    if (unreachable) return UNREACHABLE_NOTICE;
    if (died) return continuable ? UNEXPECTED_CONTINUABLE_NOTICE : UNEXPECTED_NOTICE;
    return continuable ? CONTINUABLE_NOTICE : ENDED_NOTICE;
  });
  const current = $derived(catalog.models.find((entry) => entry.id === catalog.currentId));
  /** False when the current model's catalog row says it takes no images. */
  const canSeeImages = $derived(current?.acceptsImages !== false);
  const modelName = $derived(current?.name || "This model");
  /** The session takes any file, not only photos and videos (its `files` control). */
  const anyFile = $derived(controls.has("files"));

  // ---- Modes and commands ----------------------------------------------------

  /** The session's modes can be switched from here (as ModeChips' `canSwitch`). */
  const modesOn = $derived(
    controls.has("setMode") && modes?.controllable === true && !locked && handlers.onSetMode !== undefined,
  );
  /** omp's settings turn a mode off: it offers no switch, and shows only while it is on. */
  const planUnavailable = $derived(modes?.plan.available === false);
  const goalUnavailable = $derived(modes?.goal.available === false);
  const planSwitch = $derived(modesOn && !planUnavailable);
  const goalSwitch = $derived(modesOn && !goalUnavailable);
  const planOn = $derived(modes !== undefined && modes.plan.status !== "inactive");
  const goalOn = $derived(modes !== undefined && modes.goal.status !== "inactive");
  /** Precise mode is on: entering plan or goal mode leaves it first (omp lets one be on). */
  const preciseOn = $derived(modes?.precise?.status === "active");
  /** Start goal is offered: goal mode switches, no goal runs, and no switch is out. */
  const goalStartable = $derived(goalSwitch && !goalOn && modeChange === undefined);
  /** The command list and `/name` sends: only where the bridge runs session commands. */
  const commandsOn = $derived(controls.has("commands") && !locked);
  const apps = $derived(
    appCommands({
      active,
      plan: planSwitch,
      goal: goalSwitch,
      planOn,
      goalOn,
      rename: actions.rename !== undefined,
      end: actions.end !== undefined,
    }),
  );
  const commandItems = $derived<CommandItem[]>([
    ...apps,
    ...commands.map((command) => ({ kind: "session" as const, ...command })),
  ]);
  const commandFilter = $derived(commandsOn && !commandDismissed ? commandQuery(text, apps) : undefined);
  const commandMatches = $derived(
    commandFilter === undefined ? [] : filterCommands(commandItems, commandFilter.query, commandFilter.exact),
  );
  const commandListOpen = $derived(commandFilter !== undefined);
  const commandActive = $derived(Math.min(commandIndex, Math.max(0, commandMatches.length - 1)));

  /** Attachments still going up and failed, each with its word, and how many are images. */
  const counts = $derived.by(() => {
    const uploadingKinds = new Set<AttachmentKind>();
    const failedKinds = new Set<AttachmentKind>();
    let images = 0;
    for (const attachment of attachments) {
      if (attachment.kind === "image") images += 1;
      if (attachment.status === "uploading") uploadingKinds.add(attachment.kind);
      else if (attachment.status === "error") failedKinds.add(attachment.kind);
    }
    return {
      uploading: attachments.filter((each) => each.status === "uploading").length,
      uploadingNoun: attachmentNoun(uploadingKinds),
      failed: attachments.filter((each) => each.status === "error").length,
      failedNoun: attachmentNoun(failedKinds),
      /** Some failed one may go up on Retry; one too large never will. */
      retryable: attachments.some((each) => each.status === "error" && each.retryable),
      images,
    };
  });
  const hasText = $derived(text.trim().length > 0);
  const hasReady = $derived(attachments.some((each) => each.status === "ready"));
  const trackNotes = $derived(tracker(notes));
  /** The notes on embeds that wait for a message. */
  const waiting = $derived.by(() => {
    trackNotes();
    return notes.list(sessionId);
  });
  /** There is something to send. */
  const hasMessage = $derived(hasText || hasReady || waiting.length > 0);
  const busy = $derived(sending !== undefined || interrupting);
  // An attachment going up or failed holds the message back: the notice says which.
  const photosHold = $derived(counts.uploading > 0 || counts.failed > 0);
  const blocked = $derived(locked || busy || refused !== undefined || photosHold);
  // Idle and empty, Send still opens the recent prompts while there are any.
  const recallable = $derived(!active && recentCount > 0);
  const sendDisabled = $derived(blocked || (!hasMessage && !active && !recallable));
  const actionDisabled = $derived(blocked || !hasMessage);
  /** The send options: Steer or Queue and Aside while a turn runs, Start goal, and Recent. */
  const sendOptions = $derived(!locked && refused === undefined && (active || goalStartable || recentCount > 0));
  /** The + button's title: what its menu holds now. */
  const optionsTitle = $derived.by(() => {
    const parts = ["Attach", planSwitch ? "plan mode" : "", sendOptions ? "send options" : ""].filter(
      (part) => part !== "",
    );
    const holds = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : "Attach";
    return canSeeImages ? holds : `${holds}. ${modelName} can't read images.`;
  });
  /** Send opens the send options alone: idle, Recent shows only while Send has nothing to send. */
  const menuOffered = $derived(!locked && (active || recallable || goalStartable));
  const alternate = $derived<ComposerSendMode>(mode === "followUp" ? "steer" : "followUp");
  const sendLabel = $derived(
    sending !== undefined
      ? "Sending…"
      : counts.uploading > 0
        ? "Uploading…"
        : !active
          ? "Send"
          : mode === "followUp"
            ? "Queue"
            : "Steer",
  );
  const sendTitle = $derived(
    refused ??
      (photosHold
        ? `Wait for the ${counts.uploading > 0 ? counts.uploadingNoun : counts.failedNoun} to upload, or remove the one that failed.`
        : !active
          ? recallable
            ? "Send your message. Hold for recent prompts."
            : "Send your message."
          : mode === "followUp"
            ? "Queue after the active turn. Hold for Steer and Aside."
            : "Redirect the active turn. Hold for Queue and Aside."),
  );
  /** What the session, the draft's attachments and the model say right now. */
  const liveNotice = $derived(
    [
      hostStatus ?? compacting,
      moving,
      counts.uploading > 0
        ? `Uploading a ${counts.uploadingNoun}. Send is ready when it finishes.`
        : undefined,
      counts.failed > 0
        ? `A ${counts.failedNoun} did not upload. ${counts.retryable ? "Retry or remove it" : "Remove it"} to send.`
        : undefined,
      !canSeeImages && counts.images > 0
        ? `${modelName} can't read images, so it will not see the photo.`
        : undefined,
    ]
      .filter((line) => line !== undefined)
      .join(" "),
  );

  /**
   * Read the send mode and how many recent prompts this device has: Settings
   * and other tabs change them. Not on every keystroke: as the view shows,
   * the input takes focus, a menu opens, a send ends, a turn starts
   * or ends, and another tab writes storage.
   */
  function refresh(): void {
    mode = preferences.mode;
    recentCount = recent.list().length;
  }
  refresh();

  // A word about the last turn or a refused send does not outlive what it was about.
  let seenActive = false;
  let seenRefusal: string | undefined;
  $effect(() => {
    const now = active;
    const why = refused;
    untrack(() => {
      if ((now !== seenActive || why !== seenRefusal) && sending === undefined && !interrupting)
        status = "";
      seenActive = now;
      seenRefusal = why;
      refresh();
    });
  });

  /** What the send options menu offers now: nothing (it closes), Recent alone, or the busy actions too. */
  const menuMode = $derived(
    !menuOffered || refused !== undefined ? "closed" : active ? "busy" : "idle",
  );
  // The send options menu closes once nothing in it applies; opened idle for
  // Recent, it stays while recents remain. The + menu closes once the session
  // cannot take a message. A menu whose focused action left moves focus on.
  $effect(() => {
    const now = menuMode;
    const closed = locked || refused !== undefined;
    untrack(() => {
      if (closed) optionsMenu.close();
      if (sendMenu.open && now === "closed") {
        closeMenus(null);
        return;
      }
      const node = sendMenu.open ? menuNode : optionsMenu.open ? optionsNode : null;
      if (node && !node.contains(document.activeElement))
        (menuItems(node)[0] ?? node).focus({ preventScroll: true });
    });
  });

  // ---- Drafts --------------------------------------------------------------

  /** Where this session's text is saved; unknown until its machine is. */
  let draftKey: DraftKey | undefined;
  let draftTimer = 0;
  /** The text storage holds for this session; undefined while unknown or unsaved. */
  let savedText: string | undefined;

  $effect(() => {
    const machine = machineId;
    if (machine !== undefined) untrack(() => learnMachine(machine));
  });

  /** The session's machine names where its text is saved; the first time, an empty composer gets the saved text back. */
  function learnMachine(machine: string): void {
    if (draftKey?.machineId === machine) return;
    draftKey = { machineId: machine, sessionId };
    if (input.value !== "") {
      // Typed before the machine was known: save it under the new key.
      saveDraft();
      return;
    }
    const saved = drafts.get(draftKey);
    // An untouched empty composer never writes, so it cannot delete a draft
    // another tab saved for this session.
    savedText = saved ?? "";
    if (saved === undefined) return;
    setInput(saved);
  }

  function scheduleDraftSave(): void {
    window.clearTimeout(draftTimer);
    draftTimer = window.setTimeout(saveDraft, DRAFT_SAVE_DELAY_MS);
  }

  /** Write the input's text to storage now; false when it stays in memory only. */
  function saveDraft(): boolean {
    window.clearTimeout(draftTimer);
    draftTimer = 0;
    if (draftKey === undefined) return false;
    const value = input.value;
    const saved = drafts.set(draftKey, value);
    savedText = saved ? value : undefined;
    return saved;
  }

  /** Save the input's text unless storage already holds it; false when it stays in memory only. */
  function flushDraft(): boolean {
    return input.value === savedText || saveDraft();
  }

  export function hasDraft(): boolean {
    if (attachments.length > 0 || notes.unsaved(sessionId)) return true;
    if (input.value.trim().length === 0) return false;
    return !flushDraft();
  }

  export function focus(): void {
    input.focus({ preventScroll: true });
  }

  export function say(text: string): void {
    status = text;
  }

  /** The message the last move put in the input: until edited it is no
   *  draft, and gives way to the next move. */
  let putBack: string | undefined;

  export function holdsDraft(): boolean {
    return hasText && text !== putBack;
  }

  export function sessionMoved(message: string | undefined): boolean {
    if (holdsDraft()) {
      if (message !== undefined)
        status = "The message was not put back here, because this draft is in its place.";
      return false;
    }
    putBack = message;
    if (text !== (message ?? "")) {
      setInput(message ?? "");
      scheduleDraftSave();
    }
    status = "";
    return message !== undefined;
  }

  /** Put `value` in the input, as a recall, a restored draft, a finished send or a chosen command does. */
  function setInput(value: string): void {
    input.value = value;
    text = value;
    revision += 1;
    commandsMoved();
    requestLayout();
  }

  function typed(): void {
    revision += 1;
    text = input.value;
    scheduleDraftSave();
    // A word about the last send or tap is not about what is typed now.
    if (sending === undefined) status = "";
    commandsMoved();
    requestLayout();
  }

  // ---- The command list ------------------------------------------------------

  /** The draft changed: the list starts at its first row, and opens again once the `/` is gone. */
  function commandsMoved(): void {
    commandIndex = 0;
    if (!input.value.startsWith("/")) commandDismissed = false;
  }

  /** The input's keys: the list's arrows, Enter and Escape while it shows; Ctrl or Cmd+Enter sends. */
  function inputKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const modified = event.ctrlKey || event.metaKey;
    if (commandListOpen && !modified && !event.altKey) {
      const count = commandMatches.length;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        commandDismissed = true;
        return;
      }
      if (count > 0 && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        commandIndex = (commandActive + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
        return;
      }
      const chosen = commandMatches[commandActive];
      if (event.key === "Enter" && !event.shiftKey && chosen !== undefined) {
        event.preventDefault();
        chooseCommand(chosen);
        return;
      }
    }
    if (event.key === "Enter" && modified) {
      event.preventDefault();
      void submit(mode);
    }
  }

  /** Put the caret at the end of the input, which keeps focus. */
  function caretToEnd(): void {
    input.focus({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }

  /**
   * A row was chosen. A session command goes into the input as `/name ` for
   * its arguments; an app action runs, taking the rest of the line typed
   * after its name. `/goal` and `/rename` with nothing after them wait for it.
   */
  function chooseCommand(item: CommandItem): void {
    const token = commandToken(input.value);
    const args = token?.complete && token.name === item.name ? token.args : "";
    if (item.kind === "session" || !isAppCommandName(item.name)) {
      setInput(`/${item.name} ${args}`);
      scheduleDraftSave();
      caretToEnd();
      return;
    }
    if (item.takesArgument && args.trim() === "" && !(item.name === "goal" && goalOn)) {
      setInput(`/${item.name} `);
      scheduleDraftSave();
      caretToEnd();
      return;
    }
    void runCommand(item.name, args);
  }

  /**
   * Run one of the app's actions, as chosen or sent; the draft that named it
   * clears once it went (unless it changed meanwhile). An action the session
   * cannot take now says why and leaves the draft.
   */
  async function runCommand(name: AppCommandName, args: string): Promise<void> {
    const raw = input.value;
    const sentRevision = revision;
    let done = false;
    status = "";
    switch (name) {
      case "compact":
        chips?.compact();
        done = true;
        break;
      case "plan":
        if (planUnavailable) status = "Plan mode is off in this session's omp settings.";
        else if (!planSwitch) status = "This session's modes can't be switched from here.";
        else
          done =
            (await modeChips?.switchMode({
              mode: "plan",
              action: modes?.plan.status === "inactive" ? "enter" : "exit",
            })) === true;
        break;
      case "goal":
        if (goalUnavailable) status = "Goal mode is off in this session's omp settings.";
        else if (goalOn) {
          modeChips?.openGoal();
          done = true;
        } else if (!goalSwitch) status = "This session's modes can't be switched from here.";
        else done = await startGoal(args.trim());
        break;
      case "rename":
        if (actions.rename === undefined) status = "This session can't be renamed here.";
        else {
          actions.rename(args.trim());
          done = true;
        }
        break;
      case "model":
      case "effort":
        chips?.openSheet();
        done = true;
        break;
      case "stop":
        if (!active) status = "Nothing is running to stop.";
        else {
          void stop();
          done = true;
        }
        break;
      case "search":
        actions.search();
        done = true;
        break;
      case "end":
        if (actions.end === undefined) status = "This session can't be ended from here.";
        else {
          actions.end();
          done = true;
        }
        break;
    }
    if (done && sentRevision === revision && input.value === raw) {
      setInput("");
      saveDraft();
    }
  }

  /** Start a goal on `objective`; true once the host has it. The goal chip waits for the session to show it. */
  async function startGoal(objective: string): Promise<boolean> {
    if (objective === "") {
      status = "Type the goal's objective first.";
      return false;
    }
    if (objective.length > GOAL_OBJECTIVE_MAX) {
      status = `The objective is too long. It can be up to ${GOAL_OBJECTIVE_MAX.toLocaleString()} characters.`;
      return false;
    }
    return (await modeChips?.switchMode({ mode: "goal", action: "enter", objective })) === true;
  }

  /** Start goal in the send options: the draft is the objective, and clears once the goal went. */
  async function startGoalFromDraft(): Promise<void> {
    const raw = input.value;
    const sentRevision = revision;
    closeMenus(input);
    if ((await startGoal(raw.trim())) && sentRevision === revision && input.value === raw) {
      setInput("");
      saveDraft();
    }
  }

  /** The + menu's Plan mode item asks the session to enter or leave plan mode; the item shows only what the session says. */
  function setPlan(on: boolean): void {
    if (on !== planOn) void modeChips?.switchMode({ mode: "plan", action: on ? "enter" : "exit" });
  }

  /** Files pasted into the input attach; text pastes as text. */
  function pasted(event: ClipboardEvent): void {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0 || !files.some((file) => attachmentKind(file, anyFile) !== undefined)) return;
    event.preventDefault();
    attachFiles(files);
  }

  /** Paste image is offered: a plain-HTTP page cannot read the clipboard. */
  const clipboardReadable = canReadClipboard();

  const CLIPBOARD_WAITING = "Waiting for the browser's clipboard permission…";
  /** Bumped by each clipboard read that came back: one Allow answers every tap that waited for it. */
  let clipboardReads = 0;

  /** Paste image: attach the clipboard's pictures. The first use asks for permission. */
  async function pasteImages(): Promise<void> {
    status = "";
    const round = clipboardReads;
    let settled = false;
    // The read goes first: Safari takes it only straight from the tap.
    const reading = readClipboardImages();
    // The browser may hold its question back, and then nothing else would show.
    void clipboardPermission().then((permission) => {
      if (permission === "prompt" && !settled && round === clipboardReads) status = CLIPBOARD_WAITING;
    });
    let files: File[];
    try {
      files = await reading;
    } catch (error) {
      settled = true;
      const failure = clipboardFailure(error, await clipboardPermission());
      if (round === clipboardReads) status = failure;
      return;
    }
    settled = true;
    if (round !== clipboardReads) return;
    clipboardReads += 1;
    if (status === CLIPBOARD_WAITING) status = "";
    if (files.length === 0) status = "There is no image on the clipboard.";
    else attachFiles(files);
  }

  /** Attach dropped or pasted files: photos and videos, or any file where the session takes them. */
  export function attachFiles(files: readonly File[]): void {
    if (locked || refused !== undefined) return;
    let skipped = 0;
    for (const file of files) if (!addAttachment(file)) skipped += 1;
    if (skipped > 0)
      status =
        skipped === files.length
          ? "Only photos and videos can be attached in this session."
          : "Some files were left out: only photos and videos can be attached in this session.";
  }

  // ---- Layout: the input grows with its text --------------------------------

  let measuring = false;
  let layoutFrame = 0;
  let inputWidth = 0;

  function requestLayout(): void {
    if (!measuring || layoutFrame !== 0) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      const scrollTop = input.scrollTop;
      const style = getComputedStyle(input);
      const borders =
        Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth);
      // Measuring drops the input to one row for a moment. Its box keeps its
      // height meanwhile: a composer that shrank would make the feed above it
      // taller, and a reader at the feed's end would be clamped up by the rows
      // the input lost, and stay there once it grew back.
      inputWrap.style.minHeight = `${inputWrap.getBoundingClientRect().height}px`;
      input.style.overflowY = "hidden";
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight + borders}px`;
      input.style.overflowY = "auto";
      inputWrap.style.minHeight = "";
      input.scrollTop = scrollTop;
    });
  }

  $effect(() => {
    if (!visible) {
      untrack(() => {
        closeMenus(null);
        cancelLongPress();
      });
      return;
    }
    measuring = true;
    inputWidth = 0;
    const events = new AbortController();
    const options = { signal: events.signal };
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const width = entry.borderBoxSize[0]?.inlineSize ?? entry.contentRect.width;
      if (width <= 0 || width === inputWidth) return;
      inputWidth = width;
      requestLayout();
    });
    observer.observe(input, { box: "border-box" });
    window.addEventListener("resize", requestLayout, options);
    window.visualViewport?.addEventListener("resize", requestLayout, options);
    window.visualViewport?.addEventListener("scroll", requestLayout, options);
    // A bfcache restore or a return to the foreground can bring a viewport
    // that changed while the page was away: measure again.
    window.addEventListener("pageshow", requestLayout, options);
    document.addEventListener("visibilitychange", requestLayout, options);
    untrack(() => {
      refresh();
      requestLayout();
    });
    return () => {
      measuring = false;
      observer.disconnect();
      events.abort();
      cancelAnimationFrame(layoutFrame);
      layoutFrame = 0;
    };
  });

  onMount(() => {
    const events = new AbortController();
    const options = { signal: events.signal };
    // Android may kill a backgrounded PWA without another event: save now.
    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "hidden") flushDraft();
      },
      options,
    );
    window.addEventListener("pagehide", () => flushDraft(), options);
    // Another tab sent a prompt or changed the send mode.
    window.addEventListener("storage", refresh, options);
    void document.fonts.ready.then(requestLayout);
    return () => events.abort();
  });

  onDestroy(() => {
    closeMenus(null);
    cancelLongPress();
    window.clearTimeout(draftTimer);
    flushDraft();
  });

  // ---- The menus --------------------------------------------------------------

  /** Where focus goes as the send options menu opens: Send's keys and long press pick an end; undefined leaves it to the menu. */
  let openFocus: "first" | "last" | undefined;
  /** Where focus goes as a menu closes: unset, its own button (Send for the send options, + for the + menu); null leaves it where it is. */
  let closeFocus: HTMLElement | null | undefined;
  let longPressTimer = 0;
  let longPressOpened = false;

  /** The enabled items of the menu `node`, in order. */
  function menuItems(node: HTMLElement | null): HTMLElement[] {
    return [
      ...(node?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([data-disabled]), [role="menuitemcheckbox"]:not([data-disabled])',
      ) ?? []),
    ];
  }

  /** `expand` opens with the recent prompts listed; idle, they always are. */
  function openSendMenu(at: "first" | "last", expand = false): void {
    refresh();
    if (locked || sendMenu.open || (!active && recentCount === 0 && !goalStartable)) return;
    optionsMenu.close();
    expandRecent(expand || !active);
    openFocus = at;
    sendMenu.show();
    flushSync();
    focusOpened();
  }

  function focusOpened(): void {
    const at = openFocus;
    if (at === undefined) return;
    const items = menuItems(menuNode);
    (at === "last" ? items.at(-1) : items[0])?.focus({ preventScroll: true });
    if (items.length === 0) menuNode?.focus({ preventScroll: true });
  }

  /** The + menu opened or closed itself; it opens with Recent folded, as read now. */
  function setOptionsOpen(open: boolean): void {
    if (open && !optionsMenu.open) {
      refresh();
      expandRecent(false);
    }
    optionsMenu.open = open;
  }

  /** Close whichever menu is open, and send focus to `focusTo` (see `closeFocus`). */
  function closeMenus(focusTo: HTMLElement | null | undefined): void {
    if (!sendMenu.open && !optionsMenu.open) return;
    closeFocus = focusTo;
    sendMenu.close();
    optionsMenu.close();
  }

  /** Expand (read from storage, so another tab's sends show) or collapse the list. */
  function expandRecent(open: boolean): void {
    recentPrompts = open ? recent.list() : [];
    recentCount = open ? recentPrompts.length : recent.list().length;
    recentExpanded = open && recentPrompts.length > 0;
  }

  /** Put a recent prompt in the input; a draft already there is kept above it. */
  function recall(prompt: string): void {
    const existing = input.value;
    setInput(existing.trim() === "" ? prompt : `${existing.replace(/\s+$/, "")}\n\n${prompt}`);
    closeMenus(input);
    flushSync();
    input.focus({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange(end, end);
    scheduleDraftSave();
  }

  function armLongPress(): void {
    if (locked || (!active && recentCount === 0 && !goalStartable)) return;
    longPressOpened = false;
    window.clearTimeout(longPressTimer);
    longPressTimer = window.setTimeout(() => {
      longPressTimer = 0;
      longPressOpened = true;
      openSendMenu("first");
    }, LONG_PRESS_MS);
  }

  function cancelLongPress(): void {
    window.clearTimeout(longPressTimer);
    longPressTimer = 0;
  }

  function sendClicked(): void {
    // The press that held Send open its menu is not a send.
    if (longPressOpened) {
      longPressOpened = false;
      return;
    }
    // The count in memory follows sends here and other tabs' storage writes.
    // Nothing to send: offer the recent prompts instead of doing nothing.
    if (input.value.trim() === "" && attachments.length === 0 && waiting.length === 0 && recentCount > 0) {
      openSendMenu("first", true);
      return;
    }
    void submit(mode);
  }

  function sendKeydown(event: KeyboardEvent): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    openSendMenu(event.key === "ArrowUp" ? "last" : "first");
  }

  // ---- Sending ---------------------------------------------------------------

  async function submit(how: "steer" | "followUp" | "aside"): Promise<void> {
    if (locked || sending !== undefined || interrupting || refused !== undefined) return;
    const rawDraft = input.value;
    const trimmed = rawDraft.trim();
    // A draft naming one of the app's actions runs it; one naming a session
    // command runs that; anything else, an unknown `/word` too, is text.
    const route = commandsOn ? sendRoute(trimmed, EVERY_APP_COMMAND, commands) : { kind: "text" as const };
    if (route.kind === "app" && isAppCommandName(route.name)) {
      await runCommand(route.name, route.args);
      return;
    }
    const command: PromptCommand | undefined =
      route.kind === "command" ? { name: route.name, args: route.args } : undefined;
    // A message never goes without an attachment still going up or failed;
    // the notice above the input says which, and Send is disabled meanwhile.
    if (counts.uploading > 0 || counts.failed > 0) return;
    const resources: string[] = [];
    const images: SentImage[] = [];
    for (const attachment of attachments)
      if (attachment.status === "ready" && attachment.resourceId) {
        resources.push(attachment.resourceId);
        const { file } = attachment;
        // A file goes to the host only; the echo shows photos and videos.
        if (attachment.kind !== "file")
          images.push({ url: attachment.url, file, name: file.name, mimeType: file.type, size: file.size });
      }
    // A command takes no more text than its own: the notes wait on.
    const along = /^\/[\w:-]+(\s|$)/.test(trimmed) ? [] : waiting;
    const message = [trimmed, notesText(along)].filter((part) => part !== "").join("\n\n");
    if (!message && resources.length === 0) return;
    const sentRevision = revision;
    sending = how;
    status = "Sending…";
    try {
      const sent = await handlers.onPrompt(
        message,
        how,
        resources.length > 0 ? resources : undefined,
        images,
        command,
      );
      if (sent) {
        if (trimmed) recent.add(trimmed);
        notes.remove(sessionId, along);
        // Text typed while it went is a new draft, and stays.
        if (sentRevision === revision && input.value === rawDraft) setInput("");
        clearAttachments();
        status = "";
        // Clears the saved text, or saves what was typed during the send.
        saveDraft();
      } else {
        status = notSent("Message", "Your draft is still here.");
      }
    } catch {
      status = notSent("Message", "Your draft is still here.");
    } finally {
      sending = undefined;
      refresh();
    }
  }

  /** Send now: the notes go alone, into a running turn too, and the draft stays. */
  async function sendNotes(): Promise<void> {
    if (locked || busy || refused !== undefined || waiting.length === 0) return;
    const along = waiting;
    sending = "steer";
    status = "Sending…";
    try {
      const sent = await handlers.onPrompt(notesText(along), "steer", undefined, []);
      if (sent) notes.remove(sessionId, along);
      status = sent ? "" : notSent("Notes", "They still wait here.");
    } catch {
      status = notSent("Notes", "They still wait here.");
    } finally {
      sending = undefined;
      refresh();
    }
  }

  /** Said until the session reports it has stopped (the active effect clears
   *  it), or its host says the Stop did nothing. */
  const STOP_SENT = "Stop sent. Waiting for the session to report its state.";
  /** Why the Stop now going out did nothing. */
  let stopRefusal: string | undefined;
  let seenStopError = untrack(() => stopError?.id);
  $effect(() => {
    const refused = stopError;
    untrack(() => {
      if (refused?.id === seenStopError) return;
      seenStopError = refused?.id;
      if (refused === undefined) return;
      if (interrupting) stopRefusal = refused.text;
      else if (status === STOP_SENT) status = refused.text;
    });
  });

  async function stop(): Promise<void> {
    if (locked || interrupting || sending !== undefined) return;
    interrupting = true;
    stopRefusal = undefined;
    status = "Stopping…";
    try {
      const sent = await handlers.onInterrupt();
      // Sent means the host has it; a Stop it did not get in time is not
      // sent later, so the user decides again.
      status = stopRefusal ?? (sent ? STOP_SENT : notSent("Stop"));
    } catch {
      status = notSent("Stop");
    } finally {
      interrupting = false;
    }
  }

  function continueSession(): void {
    const onContinue = handlers.onContinue;
    if (!onContinue || continuing) return;
    continuing = true;
    status = "";
    const continued = (sent: boolean): void => {
      continuing = false;
      if (!sent) status = notSent("Continue");
    };
    void onContinue(sessionId).then(continued, () => continued(false));
  }

  // ---- Attachments -------------------------------------------------------------

  /** The attachment as kept in state (its changes redraw its chip); undefined once removed. */
  function attachment(id: string): Attachment | undefined {
    return attachments.find((each) => each.id === id);
  }

  /**
   * List `file` as an attachment and send it up; false when the session does
   * not take its type. One over its size limit stays listed with why, and
   * never sends a frame.
   */
  function addAttachment(file: File): boolean {
    const kind = attachmentKind(file, anyFile);
    if (kind === undefined) return false;
    const id = `att-${++attachSeq}`;
    // Listed at once, so it shows and counts as a draft while it is prepared.
    const url = URL.createObjectURL(file);
    attachments.push({ id, kind, file, url, status: "uploading", progress: 0, reason: "", retryable: true });
    void prepareAndUpload(id, kind);
    return true;
  }

  /** A photo is resized first; a video or file goes up as it is, saved on the host, never model content. */
  async function prepareAndUpload(id: string, kind: AttachmentKind): Promise<void> {
    if (kind === "image") {
      const item = attachment(id);
      if (!item) return;
      const original = item.file;
      let prepared = original;
      try {
        prepared = await prepareImage(original);
      } catch {
        prepared = original;
      }
      const kept = attachment(id);
      if (!kept) return; // Removed while preparing.
      if (prepared !== original) {
        URL.revokeObjectURL(kept.url);
        kept.file = prepared;
        kept.url = URL.createObjectURL(prepared);
      }
    }
    const item = attachment(id);
    if (!item) return;
    const refusal = attachmentRefusal(item.file, kind);
    if (refusal !== undefined) {
      item.status = "error";
      item.reason = refusal;
      item.retryable = false;
      return;
    }
    await upload(id);
  }

  /** Send one attachment's file to the machine; a failure stays on its chip with Retry. */
  async function upload(id: string): Promise<void> {
    const item = attachment(id);
    if (!item) return;
    item.status = "uploading";
    item.progress = 0;
    item.reason = "";
    const controller = new AbortController();
    item.upload = controller;
    try {
      const resourceId = await handlers.onUpload(
        sessionId,
        item.file,
        (fraction) => {
          item.progress = fraction;
        },
        controller.signal,
      );
      if (!attachment(id)) return;
      item.status = "ready";
      item.resourceId = resourceId;
      item.progress = 1;
    } catch (error) {
      if (!attachment(id)) return;
      item.status = "error";
      item.reason = uploadFailure(error, item.kind);
    } finally {
      if (item.upload === controller) item.upload = undefined;
    }
  }

  function retry(id: string): void {
    const item = attachment(id);
    if (item?.status === "error" && item.retryable) void upload(id);
  }

  function removeAttachment(id: string): void {
    const item = attachment(id);
    if (!item) return;
    item.upload?.abort();
    URL.revokeObjectURL(item.url);
    attachments = attachments.filter((each) => each.id !== id);
  }

  /** Empty the composer once its prompt is sent. A sent photo's or video's
   *  object URL now shows it in the prompt's echo, so only the others are released. */
  function clearAttachments(): void {
    for (const item of attachments)
      if (item.status !== "ready" || item.kind === "file") URL.revokeObjectURL(item.url);
    attachments = [];
  }

  function picked(field: HTMLInputElement, many: boolean): void {
    const files = Array.from(field.files ?? []);
    attachFiles(many ? files : files.slice(0, 1));
    field.value = "";
  }

  /** How much of the chip after the model chip still shows past it, under
   *  the edge fade: the cue that the row scrolls. */
  const CHIP_PEEK_PX = 16;

  /** The model chip's width floor in `row`: its full name where that fits
   *  beside the chips before it, else the room left in view (less a peek of
   *  the next chip). 0 when nothing follows it: the row's own shrink fits it. */
  function modelRoom(row: HTMLElement): number {
    const items = [...row.children];
    const at = items.findIndex((chip) => chip.classList.contains("model-chip"));
    const model = items[at];
    if (model === undefined || at === items.length - 1) return 0;
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    let lead = 0;
    for (const chip of items.slice(0, at)) lead += chip.getBoundingClientRect().width + gap;
    const name = model.querySelector(".name");
    const natural = model.getBoundingClientRect().width + (name ? name.scrollWidth - name.clientWidth : 0);
    return Math.max(0, Math.floor(Math.min(natural, row.clientWidth - lead - gap - CHIP_PEEK_PX)));
  }

  /** Note which edges of the chips row hide chips and how wide the model
   *  chip may be, as the row scrolls and as its chips come, go or change. */
  function watchChips(node: HTMLElement): () => void {
    chipsNode = node;
    const measure = (): void => {
      const start = node.scrollLeft > 1;
      const end = node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
      if (start !== chipsMore.start || end !== chipsMore.end) chipsMore = { start, end };
      const room = modelRoom(node);
      if (room !== modelMin) modelMin = room;
    };
    const sizes = new ResizeObserver(measure);
    const watchSizes = (): void => {
      sizes.disconnect();
      sizes.observe(node);
      for (const chip of node.children) sizes.observe(chip);
    };
    // A chip coming or going, or a label changing (the model's name).
    const chipsChanged = new MutationObserver((records) => {
      if (records.some((record) => record.type === "childList" && record.target === node)) watchSizes();
      measure();
    });
    watchSizes();
    chipsChanged.observe(node, { childList: true, subtree: true, characterData: true });
    node.addEventListener("scroll", measure, { passive: true });
    untrack(measure);
    return () => {
      sizes.disconnect();
      chipsChanged.disconnect();
      node.removeEventListener("scroll", measure);
      chipsNode = undefined;
    };
  }

  // A mode turning on or off moves its chip to or from the row's start: the
  // row goes back there, so a mode that is on is always in view.
  $effect(() => {
    void planOn;
    void goalOn;
    void preciseOn;
    untrack(() => chipsNode?.scrollTo({ left: 0 }));
  });

  const plus = "M12 5v14M5 12h14";
  const camera = "M8 5h8l2 3h3v11H3V8h3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6";
</script>

{#snippet glyph(path: string, className = "")}
  <svg
    class={["glyph", className]}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="square"
    aria-hidden="true"><path d={path} /></svg
  >
{/snippet}

<!-- The send options, in the + menu and alone from Send. -->
{#snippet sendItems()}
  {#if active}
    <MenuItem
      disabled={actionDisabled}
      title={alternate === "followUp"
        ? "Start now if idle, or queue after the active turn."
        : "Redirect the active turn, or start now if idle."}
      data-send-mode={alternate}
      onSelect={() => void submit(alternate)}
      >{alternate === "followUp" ? "Queue" : "Steer"}</MenuItem
    >
    <MenuItem
      disabled={actionDisabled}
      title="Send at the next step boundary without interrupting the current tool batch."
      onSelect={() => void submit("aside")}>Aside</MenuItem
    >
  {/if}
  {#if goalStartable}
    <MenuItem
      disabled={blocked || !hasText}
      title={hasText
        ? `Start a goal: the session works toward your message until it is met.${preciseOn ? " Leaves precise mode." : ""}`
        : "Type the goal's objective first."}
      onSelect={() => void startGoalFromDraft()}>Start goal</MenuItem
    >
  {/if}
  {#if recentCount > 0}
    <RecentPrompts
      prompts={recentPrompts}
      expanded={recentExpanded}
      ontoggle={() => expandRecent(!recentExpanded)}
      onrecall={recall}
    />
  {/if}
{/snippet}

<form class="composer" aria-label="Message composer" onsubmit={(event) => event.preventDefault()}>
  <p class="notice offline" role="status">{refused ?? ""}</p>
  <EmbedNotesBar
    notes={waiting}
    disabled={locked || busy || refused !== undefined}
    onsend={() => void sendNotes()}
    onedit={(id, text) => notes.edit(sessionId, id, text)}
    onremove={(note) => notes.remove(sessionId, [note])}
    onOverlay={(close) => handlers.onOverlay(close)}
  />
  <ComposerAttachments {attachments} onretry={retry} onremove={removeAttachment} />
  <p class="notice composer-live-notice" role="status" hidden={liveNotice === ""}>{liveNotice}</p>
  <div class="input-wrap" bind:this={inputWrap}>
    {#if commandListOpen}
      <CommandList
        id={commandListId}
        items={commandMatches}
        active={commandActive}
        empty={commandMatches.length === 0 ? "No command by that name. Sending sends it as a message." : ""}
        onchoose={chooseCommand}
        onhover={(index) => (commandIndex = index)}
      />
    {/if}
    <textarea
      bind:this={input}
      class="input"
      rows="1"
      placeholder={asking ? "Queues behind the question…" : "Message OMP…"}
      aria-label="Message OMP"
      aria-keyshortcuts="Control+Enter Meta+Enter"
      aria-autocomplete={commandsOn ? "list" : undefined}
      aria-controls={commandListOpen && commandMatches.length > 0 ? commandListId : undefined}
      aria-activedescendant={commandListOpen && commandMatches.length > 0
        ? `${commandListId}-${commandActive}`
        : undefined}
      autocomplete="off"
      data-session-id={sessionId}
      disabled={locked}
      oninput={typed}
      onfocus={refresh}
      onkeydown={inputKeydown}
      onpaste={pasted}
    ></textarea>
  </div>
  <!-- Upload file: any file, where the session takes them. -->
  <input
    bind:this={fileInput}
    class="attach-file-input"
    type="file"
    multiple
    hidden
    onchange={() => picked(fileInput, true)}
  />
  <!-- Upload media: photos and videos, or only videos for a model that cannot read images. -->
  <input
    bind:this={mediaInput}
    class="attach-input"
    type="file"
    accept={canSeeImages ? "image/*,video/*" : "video/*"}
    multiple
    hidden
    onchange={() => picked(mediaInput, true)}
  />
  <!-- Camera: one photo. `capture` as an attribute: desktop Chromium lacks the property. -->
  <input
    bind:this={cameraInput}
    class="attach-camera-input"
    type="file"
    accept="image/*"
    capture="environment"
    hidden
    onchange={() => picked(cameraInput, false)}
  />
  <div class="row">
    <!-- The + menu: attach, plan mode, then the send options. A model that
         cannot read images still takes a video (the host saves it for the
         agent), so then the menu offers no camera. -->
    <Menu
      bind:open={() => optionsMenu.open, setOptionsOpen}
      bind:ref={optionsNode}
      label="Message options"
      side="top"
      align="start"
      onOpenAutoFocus={() => (closeFocus = undefined)}
      onCloseAutoFocus={(event: Event) => {
        const target = closeFocus;
        closeFocus = undefined;
        if (target === undefined) return;
        event.preventDefault();
        target?.focus({ preventScroll: true });
      }}
    >
      {#snippet trigger({ props })}
        <Button
          {...props}
          icon
          variant="secondary"
          aria-label="Message options"
          title={optionsTitle}
          disabled={locked || refused !== undefined}
        >
          {@render glyph(plus)}
        </Button>
      {/snippet}
      {#if anyFile}
        <MenuItem onSelect={() => fileInput.click()}
          >{@render glyph("M3 7h4l2 2h10v11H3zM3 7V5h7v2", "inline")}Upload file</MenuItem
        >
      {/if}
      <MenuItem onSelect={() => mediaInput.click()}
        >{@render glyph("M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9h.01", "inline")}Upload media</MenuItem
      >
      {#if canSeeImages}
        <MenuItem onSelect={() => cameraInput.click()}
          >{@render glyph(camera, "inline")}Camera</MenuItem
        >
        {#if clipboardReadable}
          <MenuItem onSelect={() => void pasteImages()}
            >{@render glyph("M8 5H5v16h14V5h-3M8 3h8v4H8z", "inline")}Paste image</MenuItem
          >
        {/if}
      {/if}
      {#if planSwitch}
        <MenuSeparator />
        <MenuCheckboxItem
          bind:checked={() => planOn, setPlan}
          title={planOn
            ? "Plan mode is on. Choose to leave it."
            : preciseOn
              ? "Plan mode is off. Choose to leave precise mode and enter it."
              : "Plan mode is off. Choose to enter it."}
          >Plan mode</MenuCheckboxItem
        >
      {/if}
      {#if sendOptions}
        <MenuSeparator />
        {@render sendItems()}
      {/if}
    </Menu>
    <div
      class={["chips", chipsMore.start && "more-start", chipsMore.end && "more-end"]}
      style:--model-min="{modelMin}px"
      {@attach watchChips}
    >
      <ModeChips
        bind:this={modeChips}
        {sessionId}
        {locked}
        {visible}
        {modes}
        {modeChange}
        controllable={controls.has("setMode") && modes?.controllable === true}
        {handlers}
        onstatus={(line) => (status = line)}
      >
        {#snippet children()}
          <ComposerChips
            {sessionId}
            {locked}
            {visible}
            {catalog}
            {model}
            {fastMode}
            {cache}
            {context}
            {hostCompacting}
            {controlErrors}
            {handlers}
            onstatus={(line) => (status = line)}
            bind:compacting
            bind:this={chips}
          />
        {/snippet}
      </ModeChips>
    </div>
    <div class="actions">
      <!-- Stop is always one tap away while a turn runs, a pending question included. -->
      {#if !locked && active}
        <Button
          icon
          variant="secondary"
          class="interrupt"
          aria-label={interrupting ? "Stopping…" : "Stop"}
          title="Stop the current turn without sending your draft."
          aria-busy={interrupting ? "true" : "false"}
          disabled={busy || refused !== undefined}
          onclick={() => void stop()}
        >
          {@render glyph("M6 6h12v12H6z")}
        </Button>
      {/if}
      <Button
        variant="primary"
        class="send"
        bind:ref={sendButton}
        disabled={sendDisabled}
        title={sendTitle}
        aria-haspopup="menu"
        aria-controls={sendMenu.open ? menuId : undefined}
        aria-expanded={sendMenu.open ? "true" : "false"}
        aria-busy={sending !== undefined ? "true" : "false"}
        data-send-mode={active ? mode : "send"}
        onclick={sendClicked}
        onpointerdown={armLongPress}
        onpointerup={cancelLongPress}
        onpointerleave={cancelLongPress}
        onpointercancel={cancelLongPress}
        oncontextmenu={(event: Event) => event.preventDefault()}
        onkeydown={sendKeydown}>{sendLabel}</Button
      >
      {#if menuOffered}
        <!-- Opened only from Send, its anchor: it has no button of its own,
             sits at Send, and gives focus back to it (Tab moves on from it). -->
        <Menu
          bind:open={sendMenu.open}
          bind:ref={menuNode}
          id={menuId}
          label="Send options"
          side="top"
          align="end"
          anchor={sendButton}
          onOpenAutoFocus={(event: Event) => {
            closeFocus = undefined;
            if (openFocus === undefined) return;
            event.preventDefault();
            focusOpened();
          }}
          onInteractOutside={() => (closeFocus = null)}
          onCloseAutoFocus={(event: Event) => {
            event.preventDefault();
            const target = closeFocus === undefined ? sendButton : closeFocus;
            closeFocus = undefined;
            target?.focus({ preventScroll: true });
          }}
        >
          {@render sendItems()}
        </Menu>
      {/if}
    </div>
  </div>
  {#if locked}
    <p class={["ended", died && "is-unexpected"]}>{endedNotice}</p>
  {/if}
  {#if continuable}
    <Button variant="primary" class="continue" disabled={continuing} onclick={continueSession}
      >Continue session</Button
    >
  {/if}
  <!-- Said once to a screen reader; the input's placeholder shows it, so no
       row comes and goes mid-turn. -->
  <p class="visually-hidden" role="status">
    {asking ? "A question is waiting above. Messages you send now queue behind it." : ""}
  </p>
  <p class="status composer-status" role="status">{status}</p>
</form>

<style>
  /* One fixed gap between the composer's rows. A row with nothing to say
     takes no box and adds no gap, so the space between the input and the
     control row never depends on the attachments or the notices. */
  .composer {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-2) calc(var(--space-3) + env(safe-area-inset-right)) var(--space-2)
      calc(var(--space-3) + env(safe-area-inset-left));
  }
  @media (min-width: 900px) {
    .composer {
      padding: var(--space-3) var(--session-bar-right) var(--space-2) var(--session-bar-left);
    }
  }

  /* 16px at every width, so a phone never zooms in on focus. */
  .input {
    display: block;
    box-sizing: border-box;
    width: 100%;
    height: 44px;
    min-height: 44px;
    max-height: min(164px, 25dvh);
    margin: 0;
    padding: 9px 11px;
    border: 1px solid var(--border-control);
    background: var(--surface);
    color: var(--text);
    font: 16px / 1.5 var(--sans);
    resize: none;
    overflow-y: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--border) var(--canvas);
  }
  .input::placeholder {
    color: var(--muted);
    opacity: 1;
  }
  .input:focus {
    border-color: var(--focus);
    outline: none;
  }
  .input:disabled {
    border-color: var(--border);
    color: var(--muted);
    cursor: not-allowed;
  }

  /* The command list opens from here, over the conversation above. */
  .input-wrap {
    position: relative;
  }

  /* The + menu, the chips, then Stop and Send at the end. */
  .row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: end;
    gap: var(--space-2);
  }
  /* A mode that is on, then the model chip, which keeps room for its name;
     what follows scrolls sideways on a narrow phone rather than crush it,
     and an edge with chips past it fades (a mask: nothing moves). */
  .chips {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .chips::-webkit-scrollbar {
    display: none;
  }
  .chips.more-end {
    mask-image: linear-gradient(to right, #000 calc(100% - var(--space-6)), transparent);
  }
  .chips.more-start {
    mask-image: linear-gradient(to left, #000 calc(100% - var(--space-6)), transparent);
  }
  .chips.more-start.more-end {
    mask-image: linear-gradient(
      to right,
      transparent,
      #000 var(--space-6),
      #000 calc(100% - var(--space-6)),
      transparent
    );
  }
  .actions {
    display: flex;
    align-items: end;
    gap: var(--space-2);
  }
  /* Wider than "Send" so Queue and Steer keep its width; Hardpoint puts a
     lone label at the start of a wide button, so centre it here. */
  .actions :global(.send) {
    min-width: 76px;
    justify-content: center;
  }
  .actions :global(.interrupt) {
    border-color: var(--danger);
    color: var(--danger);
  }
  .glyph {
    display: block;
    width: 20px;
    height: 20px;
  }
  .glyph.inline {
    display: inline-block;
    width: 18px;
    height: 18px;
    margin-right: var(--space-2);
    vertical-align: -4px;
  }

  /* What waits on the draft: the machine offline, uploads, a question above. */
  .notice {
    margin: 0;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--warn);
    background: var(--surface-hover);
    color: var(--text);
    font-size: var(--type-caption);
  }
  .notice:empty {
    display: none;
  }
  .ended {
    margin: 0;
    color: var(--muted);
    font-size: var(--type-caption);
  }
  .ended.is-unexpected {
    color: var(--danger);
  }
  .composer :global(.continue) {
    width: 100%;
  }
  /* One line about the last tap or send, progress and failure alike: the
     text carries the meaning, never the color. Marked as the interaction
     and pairing status lines are. */
  .status {
    position: relative;
    margin: 0;
    padding: var(--space-2) var(--space-3) var(--space-2) 36px;
    border-left: 2px solid var(--text);
    background: var(--surface-hover);
    color: var(--text);
    font-size: var(--type-caption);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .status::before {
    content: "";
    position: absolute;
    top: 11px;
    left: 11px;
    width: 15px;
    height: 15px;
    background: var(--status-mark) center / contain no-repeat;
  }
  .status:empty {
    display: none;
  }
  @media (forced-colors: active) {
    .status::before {
      background-image: none;
      border: 1px solid CanvasText;
    }
  }
</style>
