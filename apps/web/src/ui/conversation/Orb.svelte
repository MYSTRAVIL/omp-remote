<script lang="ts">
  import type { Attachment } from "svelte/attachments";
  // What a session does, as an animated orb on a canvas: the session rows'
  // badge and the session's wallpaper. The painter draws through an
  // attachment; the contract is in orb-painter.ts.
  import type { Activity } from "../../core/omp-orbs";
  import { orbInks } from "./orb-inks";
  import { ORB_LABELS, OrbPainter, type OrbProps } from "./orb-painter";

  // A local named `state` would make `$state` read as a store subscription.
  let { state: orb, size = 64, said = false, class: className, transitionMs = 380 }: OrbProps = $props();

  /** The state the canvas shows, which may lag behind `orb`; null for none. */
  let drawn = $state<Activity | null>(null);

  // A new size or pace starts a new painter; a new state only morphs.
  const paint: Attachment<HTMLCanvasElement> = (canvas) => {
    const painter = new OrbPainter(canvas, {
      size,
      transitionMs,
      ondrawn: (next) => {
        drawn = next;
      },
    });
    $effect(() => painter.setInks(orbInks()));
    $effect(() => painter.setState(orb));
    return () => painter.dispose();
  };
</script>

<!-- A drawing that names its state: a canvas takes no input, so role="img" fits. -->
<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<canvas
  class={className}
  role="img"
  aria-label={drawn === null ? undefined : ORB_LABELS[drawn]}
  aria-hidden={said || undefined}
  style:width="{size}px"
  style:height="{size}px"
  style:display={drawn === null ? "none" : "block"}
  {@attach paint}
></canvas>
