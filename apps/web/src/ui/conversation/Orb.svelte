<script lang="ts">
  // One animated `thinking-orbs` orb on a canvas: the session rows' badge and
  // the session's wallpaper. The engine draws through an attachment; a state
  // change morphs the dot cloud instead of cutting. The contract is in
  // orb-painter.ts.
  import type { Attachment } from "svelte/attachments";
  import { ORB_LABELS, OrbPainter, type OrbProps } from "./orb-painter";

  // A local named `state` would make `$state` read as a store subscription.
  let {
    state: orb,
    size = 64,
    dark = true,
    label,
    class: className,
    transitionMs = 380,
  }: OrbProps = $props();

  /** A state is drawn, or the last one is still fading out. */
  let shown = $state(false);

  // A new size, ink or pace starts a new painter; a new state only morphs.
  const paint: Attachment<HTMLCanvasElement> = (canvas) => {
    const painter = new OrbPainter(canvas, {
      size,
      dark,
      transitionMs,
      onshown: (next) => {
        shown = next;
      },
    });
    $effect(() => painter.setState(orb));
    return () => painter.dispose();
  };
</script>

<!-- A drawing that names its state: a canvas takes no input, so role="img" fits. -->
<!-- svelte-ignore a11y_no_interactive_element_to_noninteractive_role -->
<canvas
  class={className}
  role="img"
  aria-label={orb === null ? "Idle" : (label ?? ORB_LABELS[orb])}
  style:width="{size}px"
  style:height="{size}px"
  style:display={shown ? "block" : "none"}
  {@attach paint}
></canvas>
