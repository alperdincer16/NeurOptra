import { describe, expect, it } from 'vitest';
import { formatExtent } from '@/lib/format';

// The rule of the report (backend/neuroptra/reports/content.py, Resection.extent), for the summary and the Plans table.
describe('extent of resection in whole percent', () => {
  it('reads 100% only when no tumor is left', () => {
    // 39.84 of 40 mL removed: 0.16 mL of tumor is left
    expect(formatExtent(1 - 0.16 / 40, true)).toBe('> 99%');
    expect(formatExtent(0.996, true)).toBe('> 99%');
    expect(formatExtent(1, false)).toBe('100%');
    // Without being told, what is left is judged by the share itself
    expect(formatExtent(0.9999)).toBe('> 99%');
    expect(formatExtent(1)).toBe('100%');
  });

  it('reads 0% only when nothing was removed', () => {
    expect(formatExtent(0.003, true)).toBe('< 1%');
    expect(formatExtent(0, true)).toBe('0%');
  });

  it('rounds everything in between as before', () => {
    expect(formatExtent(0.994, true)).toBe('99%');
    expect(formatExtent(0.006, true)).toBe('1%');
    expect(formatExtent(0.5, true)).toBe('50%');
    expect(formatExtent(0.874, true)).toBe('87%');
  });

  it('stays within 0 and 100 percent', () => {
    expect(formatExtent(1.2, false)).toBe('100%');
    expect(formatExtent(-0.1, true)).toBe('0%');
  });
});
