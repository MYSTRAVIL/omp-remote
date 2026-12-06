<script lang="ts">
  // A message's host time, beside its role while Settings > Chat > Timestamps
  // is on, written in Settings > Appearance's date and time format. The host
  // time never changes once known: it is drawn from `at` and the format alone;
  // an entry with none yet draws an empty, hidden time.
  import type { DateTimePreference } from "@mystravil/hardpoint";
  import { messageTime } from "../date-time";

  let { at, format, shown }: { at: number | undefined; format: DateTimePreference; shown: boolean } = $props();

  const time = $derived(at === undefined ? undefined : messageTime(at, format, Date.now()));
</script>

<time class="message-time" datetime={time?.iso} title={time?.title} hidden={!shown}>{time?.text ?? ""}</time>
