<script lang="ts" module>
  import type { ChatTextSize, ChatToolGrouping, QuestionLayout } from "../../../core/chat-preferences";
  import type { Choice } from "./PreferenceSelect.svelte";

  const TEXT_SIZES: readonly Choice<ChatTextSize>[] = [
    { value: "small", label: "Small" },
    { value: "default", label: "Default" },
    { value: "large", label: "Large" },
  ];

  const TOOL_GROUPINGS: readonly Choice<ChatToolGrouping>[] = [
    { value: "off", label: "Off" },
    { value: "2", label: "2 or more" },
    { value: "3", label: "3 or more" },
    { value: "5", label: "5 or more" },
    { value: "10", label: "10 or more" },
  ];

  const QUESTION_LAYOUTS: readonly Choice<QuestionLayout>[] = [
    { value: "form", label: "All at once" },
    { value: "steps", label: "One at a time" },
  ];
</script>

<script lang="ts">
  // Settings > Chat: how every session's conversation reads in this browser. A
  // choice applies to open sessions at once; each control always shows what is
  // saved, so reopening Settings never shows a stale choice.
  import type { ChatPreferences } from "../../../core/chat-preferences";
  import { tracker } from "../../tracker.svelte";
  import PreferenceSelect from "./PreferenceSelect.svelte";
  import PreferenceSwitch from "./PreferenceSwitch.svelte";

  interface Props {
    chat: ChatPreferences;
  }

  let { chat }: Props = $props();

  const track = $derived(tracker(chat));
  /** What is saved now, read again after every change. */
  const saved = $derived.by(() => {
    track();
    return {
      autoScroll: chat.autoScroll,
      textSize: chat.textSize,
      timestamps: chat.timestamps,
      thinkingExpanded: chat.thinkingExpanded,
      toolOutputExpanded: chat.toolOutputExpanded,
      toolGrouping: chat.toolGrouping,
      questionLayout: chat.questionLayout,
    };
  });
  let status = $state("");
</script>

<p class="section-copy">
  These apply to every session in this browser, right away. A thinking block or tool card you
  opened or closed yourself stays as you left it.
</p>
<PreferenceSwitch
  label="Auto-scroll"
  hint="Off keeps your place when new messages arrive. Jump to latest still takes you to the end."
  checked={saved.autoScroll}
  save={(on) => chat.setAutoScroll(on)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Text size"
  choices={TEXT_SIZES}
  value={saved.textSize}
  save={(size) => chat.setTextSize(size)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSwitch
  label="Timestamps"
  hint="Each message shows the time its host reported. Messages from hosts that report none show no time."
  checked={saved.timestamps}
  save={(on) => chat.setTimestamps(on)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSwitch
  label="Expand thinking"
  hint="New thinking blocks start open."
  checked={saved.thinkingExpanded}
  save={(on) => chat.setThinkingExpanded(on)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSwitch
  label="Expand tool output"
  hint="New tool cards start open."
  checked={saved.toolOutputExpanded}
  save={(on) => chat.setToolOutputExpanded(on)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Group tool calls"
  choices={TOOL_GROUPINGS}
  value={saved.toolGrouping}
  hint={'Consecutive tool calls fold into one line, such as "17 tool calls". A message from you or the assistant ends a group.'}
  save={(grouping) => chat.setToolGrouping(grouping)}
  onoutcome={(text) => (status = text)}
/>
<PreferenceSelect
  label="Questions"
  choices={QUESTION_LAYOUTS}
  value={saved.questionLayout}
  hint="One at a time shows each question of a long ask on its own, with Back and Next."
  save={(layout) => chat.setQuestionLayout(layout)}
  onoutcome={(text) => (status = text)}
/>
<p class="field-hint preference-status" role="status">{status}</p>
