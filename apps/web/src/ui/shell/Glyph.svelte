<script lang="ts">
  // A stroked UI icon on a 24px grid, in currentColor. Sized by the global
  // `.icon` rule (20px) unless its parent says otherwise; hidden from
  // assistive technology, so its control needs its own name.
  let { d }: { d: string } = $props();
</script>

<svg
  class="icon"
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.6"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"><path {d} /></svg
>
