<script lang="ts">
  // The app's name beside its mark: "omp" in Hardpoint's pixel type, then
  // "/ remote". Ours, not a Hardpoint part; the rail and the sign-in screen
  // show it.
  import BrandMark from "./BrandMark.svelte";
</script>

<div class="brand">
  <span class="mark"><BrandMark /></span>
  <span class="name hp-pixel">omp</span>
  <span class="suffix">/ remote</span>
</div>

<style>
  .brand {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    white-space: nowrap;
  }
  .mark {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    color: var(--accent);
  }
  .mark :global(.icon) {
    width: 26px;
    height: 26px;
  }
  .name {
    line-height: var(--type-pixel-leading);
  }
  .suffix {
    color: var(--muted);
    font-family: var(--mono);
    font-size: var(--type-label);
  }
</style>
