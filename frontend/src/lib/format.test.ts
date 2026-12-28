import { describe, expect, it } from 'vitest';
import { formatBytes } from './format';

describe('formatBytes', () => {
  it('counts like the limits of the server, which sets 100 GB as 100 times 1,024³', () => {
    expect([0, 1023, 1024, 1536].map(formatBytes)).toEqual(['0 B', '1023 B', '1.0 KB', '1.5 KB']);
    expect(formatBytes(100 * 1024 ** 3)).toBe('100 GB');
    expect(formatBytes(59_000_000)).toBe('56 MB');
  });

  it('changes to the next unit instead of showing 1,024 of the last one', () => {
    expect(formatBytes(1024 ** 2 - 1)).toBe('1.0 MB');
    expect(formatBytes(9.97 * 1024)).toBe('10 KB');
  });
});
