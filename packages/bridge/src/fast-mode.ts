import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type * as OmpServiceTier from "@oh-my-pi/pi-coding-agent/config/service-tier";

/** omp's own rules for which models run in fast mode. `realizesServiceTierSetting`
 *  is missing from older omps (19.0.1): there the model's family alone counts. */
export type OmpServiceTiers = Pick<
  typeof OmpServiceTier,
  "resolveAgentServiceTierOverride"
> &
  Partial<Pick<typeof OmpServiceTier, "realizesServiceTierSetting">>;

/**
 * omp's service-tier rules, from the omp process that loaded this extension
 * (the bundle keeps the specifier external, see `build.ts`): they read the
 * running omp's model records, whose shape changes between versions. Verified
 * on the omp 19.8.6 binary from an extension outside any workspace.
 */
export function loadOmpServiceTiers(): Promise<OmpServiceTiers> {
  return import("@oh-my-pi/pi-coding-agent/config/service-tier");
}

type Model = Parameters<ExtensionAPI["setModel"]>[0];
type Family = Parameters<ExtensionAPI["setServiceTier"]>[0];

/**
 * The session's fast mode, omp's `/fast`: the priority service tier of the
 * current model's provider family. omp raises no event for a change, and its
 * tier map holds only the families that have a tier set, so whether a model
 * has fast mode at all comes from omp's own rules.
 */
export class FastMode {
  readonly #pi: Pick<ExtensionAPI, "getServiceTiers" | "setServiceTier">;
  readonly #load: () => Promise<OmpServiceTiers>;
  #loading: Promise<void> | undefined;
  #rules: OmpServiceTiers | undefined;

  constructor(
    pi: Pick<ExtensionAPI, "getServiceTiers" | "setServiceTier">,
    load: () => Promise<OmpServiceTiers> = loadOmpServiceTiers,
  ) {
    this.#pi = pi;
    this.#load = load;
  }

  /** Load omp's rules, once; no model has fast mode until then, nor when omp
   *  does not serve them. Never rejects. */
  ready(): Promise<void> {
    this.#loading ??= Promise.resolve()
      .then(this.#load)
      .then(
        (rules) => {
          this.#rules = rules;
        },
        () => undefined,
      );
    return this.#loading;
  }

  /** Whether fast mode is on for `model`, on either of the tiers omp calls
   *  fast (`/fast` and `/ultrafast`); undefined when it has none. */
  on(model: Model | undefined): boolean | undefined {
    const family = this.#family(model);
    if (family === undefined) return undefined;
    const tier = this.#pi.getServiceTiers()[family];
    return tier === "priority" || tier === "ultrafast";
  }

  /** Turn fast mode on or off for `model`'s family; false when `model` has
   *  none. Off leaves a tier that is not a fast one (`flex`) as it is. */
  set(model: Model | undefined, enabled: boolean): boolean {
    const family = this.#family(model);
    if (family === undefined) return false;
    if (this.on(model) !== enabled)
      this.#pi.setServiceTier(family, enabled ? "priority" : undefined);
    return true;
  }

  #family(model: Model | undefined): Family | undefined {
    const rules = this.#rules;
    if (!rules || !model) return undefined;
    // A relay or a cloud host can serve a family's model without its tier.
    if (rules.realizesServiceTierSetting?.("priority", model) === false)
      return undefined;
    // omp exports the family only as the key of this map.
    const [family] = Object.keys(
      rules.resolveAgentServiceTierOverride("priority", model, {}),
    );
    return family as Family | undefined;
  }
}
