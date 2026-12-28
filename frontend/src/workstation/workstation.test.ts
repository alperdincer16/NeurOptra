import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { markupOf, wordsOf } from './panels/panel.fixtures';
import { busy, useBusy } from './state/operations';
import { BusyOverlay } from './workstation';

vi.mock('./hooks', async (original) => ({ ...(await original<typeof import('./hooks')>()), useGraphicsLost: () => false }));
vi.mock('./session', async (original) => ({ ...(await original<typeof import('./session')>()), session: () => ({ signal: new AbortController().signal }) }));

const said = (): string => wordsOf(markupOf(createElement(BusyOverlay)));

it('the note about a running calculation offers to stop it', async () => {
  expect(said()).toBe('');
  const work = Promise.withResolvers<void>();
  const running = busy('Resecting', () => work.promise);
  await vi.waitFor(() => expect(said()).toBe('Resecting Stop'));
  work.resolve();
  await running;
  expect(said()).toBe('');
});

it('the note about a task that only waits for the server offers nothing', () => {
  useBusy.setState({ label: 'Creating the mask', stop: null });
  expect(said()).toBe('Creating the mask');
  useBusy.setState({ label: null });
});
