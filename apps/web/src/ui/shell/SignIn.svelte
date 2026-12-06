<script lang="ts">
  // The sign-in screen: the password while the relay offers it, and a passkey
  // while the relay offers passkeys and this browser can use them (an HTTPS
  // page with WebAuthn). Its status line says each step, refusal and failure;
  // `main` replaces the whole screen once a sign-in succeeds.
  // The first sign-in screen a tab shows is a first load, in Hardpoint's
  // expressive tier: its blocks stagger in once. A later one (signed out,
  // a sign-in that expired) is quiet.
  import { Button, Checkbox, TextField } from "@mystravil/hardpoint";
  import { Motion } from "@mystravil/hardpoint/motion";
  import { onMount, untrack } from "svelte";
  import { firstLoad } from "../../core/first-load";
  import Brand from "./Brand.svelte";
  import BrandMark from "./BrandMark.svelte";
  import { type SignInProps, passwordRefusalText } from "./sign-in";

  let {
    methods,
    passkeyAvailable,
    keepSignedIn = true,
    notice,
    onPasswordLogin,
    onPasskeyLogin,
  }: SignInProps = $props();

  const uid = $props.id();
  const first = firstLoad("sign-in");
  /** The blocks carry Hardpoint's stagger until it has played, never again. */
  let entering = $state(first);
  let screen: HTMLElement | undefined;
  const usePassword = $derived(methods.password);
  const usePasskey = $derived(methods.passkey && passkeyAvailable);
  const copy = $derived(
    usePassword
      ? usePasskey
        ? "Sign in with your password or a passkey."
        : "Sign in with the password set on your server."
      : usePasskey
        ? "Use your passkey to securely connect to your workspace."
        : "This server signs in with passkeys only, and passkeys need HTTPS. Open this app at the server's HTTPS address.",
  );

  let remember = $state(untrack(() => keepSignedIn));
  let password = $state("");
  let passwordInput = $state<HTMLInputElement | null>(null);
  let busy = $state(false);
  let status = $state("");

  // Set once the live region is on screen, so assistive technology reads it.
  onMount(() => {
    if (notice !== undefined) status = notice;
  });

  // The stagger's classes go once its animations end, so nothing on this
  // screen replays it. Reduced motion runs none: they go at once.
  onMount(() => {
    if (!entering) return;
    const running = (screen?.getAnimations({ subtree: true }) ?? []).filter(
      (animation) => animation instanceof CSSAnimation && animation.animationName === "hp-enter",
    );
    void Promise.allSettled(running.map((animation) => animation.finished)).then(() => {
      entering = false;
    });
  });

  async function run(action: () => Promise<void>, failure: string): Promise<void> {
    busy = true;
    try {
      await action();
    } catch {
      status = failure;
    } finally {
      busy = false;
    }
  }

  function signInWithPasskey(): void {
    void run(async () => {
      status = "Waiting for passkey…";
      if (!(await onPasskeyLogin(remember))) status = "Sign-in failed.";
    }, "Could not complete the passkey request. Please try again.");
  }

  // Enter in the field submits the form; a disabled submit button already
  // blocks implicit submission, the guard covers programmatic submits.
  function signInWithPassword(event: SubmitEvent): void {
    event.preventDefault();
    if (busy || password.length === 0) return;
    void run(async () => {
      status = "Signing in…";
      const result = await onPasswordLogin(password, remember);
      // Signed in: `main` has moved on. Refused: the password stays to fix.
      if (result.ok) return;
      status = passwordRefusalText(result);
      passwordInput?.focus();
    }, "Couldn't sign in. Check your connection and try again.");
  }
</script>

{#snippet lock()}
  <svg
    class="icon lock"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.6"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5zM12 14v3" /></svg
  >
{/snippet}

<Motion tier={first ? "expressive" : "quiet"}>
  <main class="sign-in" bind:this={screen}>
    <section class="story">
      <div class={[entering && "hp-enter"]} style:--i={entering ? 0 : undefined}><Brand /></div>
      <div class={["introduction", entering && "hp-enter"]} style:--i={entering ? 1 : undefined}>
        <p class="kicker hp-label">Your remote workspace</p>
        <h1 class="title hp-display">{"Good work.\nFrom wherever."}</h1>
        <p class="copy hp-body">
          Your machines, your OMP sessions. Follow the conversation, guide the next step, and answer
          when you're needed.
        </p>
      </div>
      <p
        class={["privacy", "hp-caption", entering && "hp-enter"]}
        style:--i={entering ? 2 : undefined}
      >
        {@render lock()}<span>Session content stays between your browser and your machines.</span>
      </p>
    </section>
    <section class="panel" aria-labelledby="{uid}-title" aria-busy={busy || undefined}>
      <div class={["card", entering && "hp-enter"]} style:--i={entering ? 3 : undefined}>
        <div class="card-mark"><BrandMark /></div>
        <h2 id="{uid}-title" class="card-title hp-page-title">Open your workspace</h2>
        <p class="card-copy hp-body">{copy}</p>
        <div class="remember">
          <Checkbox
            bind:checked={remember}
            label="Keep me signed in on this device"
            hint="Without it, this sign-in lasts 1 hour."
          />
        </div>
        {#if usePassword}
          <form class="password-form" novalidate onsubmit={signInWithPassword}>
            <TextField
              label="Password"
              type="password"
              bind:value={password}
              bind:ref={passwordInput}
              name="password"
              autocomplete="current-password"
              autocapitalize="off"
              spellcheck={false}
              required
              hint="Forgot it? Set a new one on the server with omp-remote passwd."
            />
            <Button
              variant="primary"
              type="submit"
              class="wide"
              disabled={busy || password.length === 0}>Sign in</Button
            >
          </form>
        {/if}
        {#if usePassword && usePasskey}
          <div class="divider hp-label">Or</div>
        {/if}
        {#if usePasskey}
          <Button
            variant={usePassword ? "secondary" : "primary"}
            class="wide"
            disabled={busy}
            onclick={signInWithPasskey}>{@render lock()}Continue with passkey</Button
          >
        {/if}
        <p class="status hp-caption" role="status" aria-live="polite">{status}</p>
      </div>
      <p
        class={["security", "hp-mono", "hp-caption", entering && "hp-enter"]}
        style:--i={entering ? 4 : undefined}
      >
        {usePasskey && !usePassword
          ? "PASSKEY ACCESS / SEALED SESSION CONTENT"
          : "SIGNED-IN ACCESS / SEALED SESSION CONTENT"}
      </p>
    </section>
  </main>
</Motion>

<style>
  /* One column on a phone: the brand and the headline over the card. From
     900px the story fills the left half and the card centres in the right. */
  .sign-in {
    display: flex;
    flex-direction: column;
    min-height: 100%;
    height: 100%;
    overflow: auto;
    padding: calc(var(--space-6) + env(safe-area-inset-top))
      calc(var(--space-6) + env(safe-area-inset-right))
      calc(var(--space-6) + env(safe-area-inset-bottom))
      calc(var(--space-6) + env(safe-area-inset-left));
    background: var(--canvas);
  }
  .story,
  .panel {
    min-width: 0;
  }
  .introduction {
    margin: var(--space-10) 0 var(--space-8);
  }
  /* Not `.eyebrow`: app.css sets that one in mono. */
  .kicker {
    margin: 0;
    color: var(--muted);
  }
  .title {
    margin: var(--space-4) 0 0;
    white-space: pre-line;
  }
  .copy {
    max-width: 30em;
    margin: var(--space-5) 0 0;
    color: var(--muted);
  }
  /* The privacy line and the card's mark show beside the story only. */
  .privacy,
  .card-mark {
    display: none;
  }

  .card {
    padding: var(--space-6);
    border: 1px solid var(--border);
    background: var(--surface);
  }
  .card-title {
    margin: 0;
  }
  .card-copy {
    margin: var(--space-3) 0 var(--space-6);
    color: var(--muted);
  }
  .remember {
    margin-bottom: var(--space-4);
  }
  .password-form {
    display: grid;
    gap: var(--space-4);
  }
  /* The sign-in actions span the card, label and glyph together. */
  .card :global(.wide) {
    width: 100%;
    justify-content: center;
    gap: var(--space-2);
  }
  .card .lock {
    width: var(--space-4);
    height: var(--space-4);
  }
  .divider {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    margin: var(--space-6) 0 var(--space-4);
    color: var(--muted);
  }
  .divider::before,
  .divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  /* One neutral line for progress and failures alike: the text carries the
     meaning, never the colour. Empty, it takes no room. */
  .status {
    margin: var(--space-4) 0 0;
    padding: var(--space-3);
    border-left: 2px solid var(--text);
    background: var(--surface-hover);
    color: var(--text);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .status:empty {
    display: none;
  }
  .security {
    margin: var(--space-6) 0 0;
    color: var(--muted);
    text-align: center;
  }

  @media (min-width: 900px) {
    .sign-in {
      display: grid;
      grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr);
      padding: 0;
    }
    .story {
      display: flex;
      flex-direction: column;
      padding: var(--space-12) var(--space-12) var(--space-10);
      border-right: 1px solid var(--border);
    }
    .introduction {
      margin: auto 0;
      padding: var(--space-16) 0;
    }
    .copy {
      max-width: 26em;
      margin-top: var(--space-6);
    }
    .privacy {
      display: flex;
      align-items: flex-start;
      gap: var(--space-3);
      max-width: 360px;
      margin: 0;
      color: var(--muted);
    }
    .privacy .lock {
      flex: none;
      width: var(--space-4);
      height: var(--space-4);
    }
    .panel {
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      padding: var(--space-10);
    }
    .card {
      width: 100%;
      max-width: 408px;
      padding: var(--space-8);
    }
    .card-mark {
      display: grid;
      place-items: center;
      width: 42px;
      height: 42px;
      margin-bottom: var(--space-6);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .security {
      margin-top: var(--space-8);
    }
  }

  @media (min-width: 1200px) {
    .story {
      padding: var(--space-12) var(--space-16);
    }
    .panel {
      padding: var(--space-16);
    }
  }

  /* A phone keyboard reduces the viewport: keep the card in reach. */
  @media (max-height: 650px) {
    .introduction {
      margin-top: var(--space-6);
      margin-bottom: var(--space-6);
    }
  }
</style>
