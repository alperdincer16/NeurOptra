import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { holdToast, releaseToast, toast, useToasts } from './feedback';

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

it('takes an error away as well, which would stay otherwise', () => {
  const over = new AbortController();
  toast.error('Your changes are no longer saved', 'This case is archived.', { signal: over.signal });
  vi.advanceTimersByTime(600_000);
  expect(useToasts.getState().items).toMatchObject([{ title: 'Your changes are no longer saved', description: 'This case is archived.' }]);
  over.abort();
  expect(titles()).toEqual([]);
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

it('keeps a message while somebody points at it, and lets it go after its full time again', () => {
  toast.success('Plan deleted', { action: { label: 'Undo', run: () => undefined } });
  const [{ id }] = useToasts.getState().items;
  vi.advanceTimersByTime(4000);
  holdToast(id);
  vi.advanceTimersByTime(60_000);
  expect(titles()).toEqual(['Plan deleted']);
  releaseToast(id);
  vi.advanceTimersByTime(4999);
  expect(titles()).toEqual(['Plan deleted']);
  vi.advanceTimersByTime(1);
  expect(titles()).toEqual([]);
});

it('keeps an error until it is dismissed, also after somebody has pointed at it', () => {
  toast.error('The plan was not saved', 'The server cannot be reached.');
  const [{ id }] = useToasts.getState().items;
  holdToast(id);
  releaseToast(id);
  vi.advanceTimersByTime(600_000);
  expect(titles()).toEqual(['The plan was not saved']);
});
