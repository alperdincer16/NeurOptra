import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('hears of a step before a router that listens from later on, and can keep it from it', async () => {
  // At the window, the order in which they were added counts for listeners of both phases.
  const listeners: ((event: Event) => void)[] = [];
  vi.stubGlobal('window', { addEventListener: (_name: string, listener: (event: Event) => void) => void listeners.push(listener) });
  const { beforeRouter } = await import('./history-steps');
  const router = vi.fn();
  window.addEventListener('popstate', router);
  const step = () => {
    let stopped = false;
    const event = { stopImmediatePropagation: () => void (stopped = true) } as unknown as Event;
    for (const listener of listeners) if (!stopped) listener(event);
  };
  step();
  expect(router).toHaveBeenCalledTimes(1);
  const end = beforeRouter((event) => event.stopImmediatePropagation());
  step();
  expect(router).toHaveBeenCalledTimes(1);
  end();
  step();
  expect(router).toHaveBeenCalledTimes(2);
});
