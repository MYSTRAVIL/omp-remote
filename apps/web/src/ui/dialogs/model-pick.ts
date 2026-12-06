import type { PendingClock, PendingSchedule } from "@mystravil/hardpoint";
import type { CatalogModel, CatalogRole } from "@omp-remote/protocol";
import type { Snippet } from "svelte";

/** What a picker lists: a session's live catalog or a machine's last-known one. */
export interface PickerCatalog {
  readonly models: readonly CatalogModel[];
  readonly roles: readonly CatalogRole[];
  /** The chosen model's catalog id; rows that resolve to it are marked current. */
  readonly currentId?: string;
  readonly currentEffort?: string;
}

/** What a tap chose. `default` clears the choice; only offered with `defaultLabel`. */
export type ModelPick =
  | { readonly kind: "default" }
  | { readonly kind: "role"; readonly role: CatalogRole }
  | { readonly kind: "model"; readonly model: CatalogModel }
  | { readonly kind: "effort"; readonly level: string };

/**
 * `ModelPicker.svelte`: the model picker the composer drawer, New session and
 * Settings share. A root list (Roles, Models, and Effort when offered) drills
 * into each, with Back returning to the root. Hosts decide what a pick does:
 * set a live session's model, or fill in the model a new session starts with.
 */
export interface ModelPickerProps {
  /** `h2` as a drawer's own title, `h3` inside a dialog section, `h4` in a
   *  Settings subsection. The Models list's provider headings sit one level under. */
  heading: "h2" | "h3" | "h4";
  /** Title of the root list; each drilled-in list is titled by its name. */
  rootTitle: string;
  /** Offer the Effort list (a live session). New session and Settings pick
   *  model only here; each has its own effort control beside the picker. */
  effort: boolean;
  /** Label of a first root row that clears the choice, e.g. the host default. */
  defaultLabel?: string;
  /** What the lists show, read as a list is drawn: on `reset()`, `render()`, a
   *  move between lists or a search. A list on screen with rows stays as
   *  drawn; one drawn from an empty catalog takes a new one at once. */
  catalog: PickerCatalog;
  /** The catalog is not known yet: no list says it is empty. Past Hardpoint's
   *  skeleton delay the values and rows show skeletons, which stay the
   *  skeleton hold once shown; when the wait ends the lists draw `catalog`.
   *  Undefined reads `false`. */
  pending?: boolean;
  /** Times the skeletons' delay and hold (`ControlHandlers.schedule`); the
   *  window's timer when undefined. Read once, as the picker is made. */
  schedule?: PendingSchedule | undefined;
  /** The clock `schedule` runs on (`ControlHandlers.now`). */
  now?: PendingClock | undefined;
  /** A bordered well inside a form (New session, Settings): its header shows
   *  only inside a list. Without it the picker fills a sheet (the drawer): the
   *  header stays and the list scrolls under it. */
  inline?: boolean;
  /** The title's id, for a host's `aria-labelledby`; made up when omitted. */
  titleId?: string;
  /** Host controls after the title, e.g. the drawer's Close. */
  headerEnd?: Snippet;
  /** Host controls after the root list, e.g. Compact and the context readout. */
  rootEnd?: Snippet;
  onPick(pick: ModelPick): void;
}

/** What `mount(ModelPicker, …)` returns, and `bind:this` holds. */
export interface ModelPickerControls {
  /** Back to the root list, e.g. as the drawer opens or after a pick. */
  reset(): void;
  /** Redraw the list on screen from the catalog now; a focused row keeps focus. */
  render(): void;
}

/** The picker's lists: the root, and the three it drills into. */
export type PickerView = "root" | "roles" | "models" | "effort";

/** Each drilled-in list's title, which is also its row's name in the root list. */
export const LIST_TITLES: Record<Exclude<PickerView, "root">, string> = {
  roles: "Roles",
  models: "Models",
  effort: "Effort",
};

/** Offered when the current model lists no effort levels of its own. */
export const EFFORT_LEVELS: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** One row that picks: what it reads, whether it is the current choice, what a tap picks. */
export interface PickRow {
  /** Unique in its list and stable across redraws, so focus can follow a row. */
  readonly key: string;
  readonly label: string;
  /** Muted text after the label; "" for none. */
  readonly detail: string;
  readonly current: boolean;
  readonly pick: ModelPick;
}

/** The Models list's provider groups, in catalog order. */
export interface ProviderGroup {
  readonly provider: string;
  readonly rows: readonly PickRow[];
}

/** Whether the Models list offers a search box: a short list is quicker to scan than to search. */
export function searchable(models: readonly CatalogModel[]): boolean {
  return models.length >= 8;
}

/** The models whose name, provider or id holds every word of `query` (trimmed, lower case). */
export function matching(
  models: readonly CatalogModel[],
  query: string,
): readonly CatalogModel[] {
  if (query === "") return models;
  const words = query.split(/\s+/);
  return models.filter((model) => {
    const haystack =
      `${model.name} ${model.provider} ${model.id}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export function roleRows(catalog: PickerCatalog): PickRow[] {
  return distinct(
    catalog.roles.map(
      (role): PickRow => ({
        key: `role:${role.role}`,
        label: role.role,
        detail: role.modelName ?? role.modelId,
        current: role.modelId === catalog.currentId,
        pick: { kind: "role", role },
      }),
    ),
  );
}

/** `shown` (the catalog's models, or those a search matches) grouped by provider. */
export function modelGroups(
  catalog: PickerCatalog,
  shown: readonly CatalogModel[],
): ProviderGroup[] {
  const rows = distinct(
    shown.map((model): PickRow & { readonly provider: string } => ({
      provider: model.provider,
      key: `model:${model.id}`,
      label: model.name,
      detail: model.acceptsImages === false ? "Text only" : "",
      current: model.id === catalog.currentId,
      pick: { kind: "model", model },
    })),
  );
  const groups = new Map<string, PickRow[]>();
  for (const row of rows) {
    const group = groups.get(row.provider);
    if (group) group.push(row);
    else groups.set(row.provider, [row]);
  }
  return [...groups].map(([provider, rows]) => ({ provider, rows }));
}

/** The current model's own effort levels, or every level when it lists none. */
export function effortRows(catalog: PickerCatalog): PickRow[] {
  const current = catalog.models.find(
    (model) => model.id === catalog.currentId,
  );
  const levels =
    current && current.efforts.length > 0 ? current.efforts : EFFORT_LEVELS;
  return distinct(
    levels.map(
      (level): PickRow => ({
        key: `effort:${level}`,
        label: level,
        detail: "",
        current: level === catalog.currentEffort,
        pick: { kind: "effort", level },
      }),
    ),
  );
}

/** A catalog that names something twice still draws a row per entry, each keyed apart. */
function distinct<Row extends PickRow>(rows: Row[]): Row[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const count = (seen.get(row.key) ?? 0) + 1;
    seen.set(row.key, count);
    return count === 1 ? row : { ...row, key: `${row.key}#${count}` };
  });
}
