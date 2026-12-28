import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast, useToasts } from './feedback';

const titles = () => useToasts.getState().items.map((item) => item.title);

beforeEach(() => {
  vi.useFakeTimers();
  useToasts.setState({ items: [] });
});
afterEach(() => {
  vi.useRealTimers();
});

it('takes a message away when what it says no longer holds', () => {
  const over = new AbortController();
  toast.info('Remeshing is taking a while', { action: { label: 'Stop', run: () => undefined }, durationMs: 15_000, signal: over.signal });
  toast.info('Something else');
  expect(titles()).toEqual(['Remeshing is taking a while', 'Something else']);
  over.abort();
  expect(titles()).toEqual(['Something else']);
});

it('does not show a message that no longer holds', () => {
  toast.warn('Too late', { signal: AbortSignal.abort() });
  expect(titles()).toEqual([]);
});

it('still lets a message go after its time', () => {
  const over = new AbortController();
  toast.info('Remeshing is taking a while', { durationMs: 15_000, signal: over.signal });
  vi.advanceTimersByTime(14_999);
  expect(titles()).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(titles()).toHaveLength(0);
  over.abort();
  expect(titles()).toHaveLength(0);
});
