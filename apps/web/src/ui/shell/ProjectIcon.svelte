<script lang="ts">
  // A project's icon beside its name: the host's icon.svg or icon.png drawn as
  // authored, in its own colours (no tint, no mask), fitted and centred in a
  // square. 1em square, so it takes its size from the text beside it and never
  // makes that line taller. Decorative: the name beside it says the project. A
  // project without an icon draws nothing.
  import type { ProjectIcon } from "@omp-remote/protocol";

  let { icon }: { icon: ProjectIcon | undefined } = $props();

  // A `data:` URL (the CSP's img-src allows it). The type is one of two known
  // image types and the data is whole base64, both checked where they came in,
  // so neither can leave the attribute or the URL. An SVG drawn through <img>
  // runs no script and loads nothing.
  const src = $derived(icon === undefined ? undefined : `data:${icon.type};base64,${icon.data}`);
</script>

{#if src !== undefined}
  <img class="project-icon" {src} alt="" aria-hidden="true" draggable="false" />
{/if}

<style>
  .project-icon {
    display: inline-block;
    flex: none;
    width: 1em;
    height: 1em;
    vertical-align: -0.125em;
    object-fit: contain;
    object-position: center;
  }
</style>
