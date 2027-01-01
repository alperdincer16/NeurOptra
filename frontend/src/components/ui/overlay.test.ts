import { expect, it } from 'vitest';
import { confirm } from './overlay';

it('a question that is over closes like a Cancel, and leaves the next one open', async () => {
  const [over, later] = [new AbortController(), new AbortController()];
  const first = confirm({ title: 'Lose the edits?', confirmLabel: 'Discard' }, over.signal);
  over.abort();
  expect(await first).toBe(false);
  // One question takes the place of another. What ends the first does not end the second.
  const replaced = confirm({ title: 'Lose the edits?', confirmLabel: 'Discard' }, later.signal);
  let answer: boolean | null = null;
  const next = confirm({ title: 'Delete the plan?', confirmLabel: 'Delete' });
  void next.then((ok) => (answer = ok));
  expect(await replaced).toBe(false);
  later.abort();
  await Promise.resolve();
  expect(answer).toBeNull();
});
