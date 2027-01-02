import { vi } from 'vitest';

// A surface is really calculated in many tests. On a busy machine that takes longer than the second for
// which vi.waitFor looks, and the test would fail for that alone.
const waitFor = vi.waitFor;
vi.waitFor = (callback, options) => waitFor(callback, { timeout: 20_000, ...(typeof options === 'number' ? { timeout: options } : options) });
