import { describe, expect, it } from 'vitest';
import { describeMetadata } from './metadata';

const text = (metadata: Record<string, unknown>) => describeMetadata(metadata).map((detail) => `${detail.label}: ${detail.text}`);

describe('describeMetadata', () => {
  it('counts the diffusion weightings of a series', () => {
    expect(text({ b_values: [0, 1000, 1000, 1000] })).toEqual(['b-values (s/mm²): 0, 1000 (3)']);
  });

  it('says so where a file does not state the weighting of a volume', () => {
    expect(text({ b_values: [0, 1000, null] })).toEqual(['b-values (s/mm²): 0, 1000, not stated']);
  });
});
