import { GlobalRegistrator } from "@happy-dom/global-registrator";

/** Unregister happy-dom once the microtasks already queued have run.
 *  `unregister` removes `document` at once, so work still queued then (a
 *  Svelte flush, a transition's start, a bits-ui scroll-lock step) fails
 *  between tests; whether any is left when `afterAll` starts depends on the
 *  runner. One event-loop turn runs it all first, with the DOM still there.
 *  Timers that are still pending die with the window, which `unregister`
 *  closes. */
export async function unregisterDom(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
  await GlobalRegistrator.unregister();
}
