<script lang="ts">
  // The rail's filter box, shown once the list is long: a Hardpoint search
  // field. The rail owns the text, so it survives the box coming and going.
  import { TextField } from "@mystravil/hardpoint";

  /** `value`: the filter text. Bindable. */
  let { value = $bindable("") }: { value?: string } = $props();
</script>

<div class="tree-filter">
  <TextField
    bind:value
    type="search"
    label="Filter sessions"
    labelHidden
    placeholder="Filter sessions"
    aria-label="Filter sessions by title, project, or machine"
    class="tree-filter-input"
    autocomplete="off"
    spellcheck={false}
  />
</div>

<style>
  .tree-filter {
    padding: 0 0 calc(var(--space-4) * var(--density));
  }
</style>
