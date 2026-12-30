<script lang="ts">
  // An HTML file from the host, running its scripts. The app's own CSP forbids
  // them, and a frame made here would inherit it, so the file runs in
  // `embed-page.html`, which the server sends with a CSP of its own. The frame
  // is sandboxed without an origin: it reaches neither this app's storage nor
  // its keys.
  let { page, title }: { page: Blob; title: string } = $props();

  let frame = $state<HTMLIFrameElement>();

  async function hand(event: MessageEvent): Promise<void> {
    const target = frame?.contentWindow;
    if (!target || event.source !== target || event.data !== "omp-embed-ready") return;
    // Without an origin, the frame can be named by none.
    target.postMessage(await page.text(), "*");
  }
</script>

<svelte:window onmessage={hand} />

<iframe
  bind:this={frame}
  class="embed-page"
  src="{import.meta.env.BASE_URL}embed-page.html"
  sandbox="allow-scripts allow-forms"
  referrerpolicy="no-referrer"
  {title}
></iframe>

<style>
  .embed-page {
    display: block;
    width: 100%;
    height: min(70dvh, 640px);
    border: 0;
    background: white;
  }
</style>
