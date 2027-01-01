/**
 * Steps in the history of the browser, before the router hears of them. The Back button stays within
 * the application: there is no 'beforeunload', and the router takes the page away at once. At the
 * window, listeners are called in the order in which they were added, also those of the capture phase.
 * This one is there before that of the router, because the root layout loads this file.
 */
type Listener = (event: PopStateEvent) => void;
let first: Listener | null = null;
export const heard: Listener = (event) => first?.(event);
if (typeof window !== 'undefined') window.addEventListener('popstate', heard);

/** `listener` hears of every step first. Its `stopImmediatePropagation` keeps the step from the router. Returns how to end that. */
export function beforeRouter(listener: Listener): () => void {
  first = listener;
  return () => {
    if (first === listener) first = null;
  };
}
