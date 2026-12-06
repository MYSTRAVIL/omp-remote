/**
 * Props a hand-built owner changes after it mounts a Svelte island: pass the
 * returned object as `props` to `mount()`, then assign its fields. `$state`
 * only works in `.svelte` and `.svelte.ts` files, hence this module.
 */
export function islandProps<T extends object>(initial: T): T {
  const props = $state(initial);
  return props;
}
