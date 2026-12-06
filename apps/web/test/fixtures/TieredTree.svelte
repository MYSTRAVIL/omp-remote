<script lang="ts">
  // Fixture for session-tree-view.test.ts: the rail inside a motion tier, as
  // the workspace draws it on a first load (expressive) or any later (quiet).
  import { Motion, type MotionTier } from "@mystravil/hardpoint/motion";
  import SessionTree from "../../src/ui/shell/SessionTree.svelte";
  import type { SessionTreeProps } from "../../src/ui/shell/tree-view";

  let { tier, ...rail }: SessionTreeProps & { tier: MotionTier } = $props();
</script>

<Motion {tier}><SessionTree {...rail} /></Motion>
