import { mount } from "svelte";
import ProjectPicker from "./ProjectPicker.svelte";
import type { ProjectPickerControls, ProjectPickerProps } from "./project-pick";

/**
 * During the move to Svelte: mounts the picker in a node a hand-built owner
 * keeps. Pass `islandProps(…)` as `props` to change them later, and `unmount`
 * the result when the owner discards the node.
 */
export function mountProjectPicker(
  target: Element,
  props: ProjectPickerProps,
): ProjectPickerControls {
  // tsc types .svelte imports through svelte.d.ts, which knows no exports;
  // svelte-check sees the real ones.
  return mount(ProjectPicker, {
    target,
    props,
  }) as unknown as ProjectPickerControls;
}
