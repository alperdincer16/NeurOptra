import { describe, expect, it } from 'vitest';
import type { MeshVersion } from '@/lib/api/types';
import { sizeNotes } from './size-notes';

const SIZE = { areaMm2: 4800, volumeMm3: 12_000, overlapMm3: 0 };
const RESIZED = 'An affine registration changed the size of this series. Volumes are measured in the coordinates of the case, where they are 6.1% larger than in the scan itself.';
const BUILT_AGAIN = 'This surface was built again from the segmentation and does not contain the corrections of version 3.';
const version = (kind: MeshVersion['kind'], max_mm: number | null, notes?: unknown): MeshVersion =>
  ({ id: 'v2', kind, deviation: max_mm === null ? null : { max_mm, mean_mm: 0.2, tolerance_mm: 1 }, quality: notes === undefined ? {} : { notes } }) as unknown as MeshVersion;
const texts = (...given: Parameters<typeof sizeNotes>): string[] => sizeNotes(...given).map(({ text }) => text);

describe('what stands beside the volume', () => {
  it('is how far an edited surface is from the original, when that is more than the tolerance', () => {
    expect(sizeNotes(SIZE, version('edited', 12.3))).toEqual([{ text: 'Up to 12.3 mm from the original, more than 1 mm. Compare it with the images.', warn: true }]);
    expect(texts(SIZE, version('edited', 0.6))).toEqual([]);
    expect(texts(SIZE, version('edited', 1))).toEqual([]);
    // What the server says of the original is its distance to the segmented voxels.
    expect(texts(SIZE, version('original', 1.4))).toEqual([]);
  });
  it('is that nobody knows how far, but not while a correction is on its way to the server', () => {
    expect(sizeNotes(SIZE, version('edited', null))).toEqual([{ text: 'Distance to the original: not measured' }]);
    expect(texts(SIZE, version('original', null))).toEqual([]);
    expect(texts(SIZE, version('simulated', null))).toEqual([]);
    expect(texts(SIZE, undefined)).toEqual([]);
  });
  it('is that the volume is not exact because parts overlap', () => {
    const note = 'Parts of this surface overlap: about 4.00 mL counts more than once in the volume.';
    expect(sizeNotes({ ...SIZE, overlapMm3: 4000 }, undefined)).toEqual([{ text: note, warn: true }]);
    expect(sizeNotes({ ...SIZE, overlapMm3: 4000 }, version('original', 0.3))).toEqual([{ text: note, warn: true }]);
  });
  it('is how much parts share, without a warning, because the volume counts it once', () => {
    expect(sizeNotes({ ...SIZE, sharedMm3: 4000 }, undefined)).toEqual([{ text: 'Parts of this surface overlap by about 4.00 mL. This space is counted once.' }]);
  });
  it('is that the volume was measured here, where the server gives none', () => {
    const note = 'Parts of this surface share edges. Its volume was measured here. Reports, exports and the comparison of plans give none for it. “Rebuild closed” makes one closed surface of its parts.';
    expect(sizeNotes({ ...SIZE, onlyHere: true }, version('original', 0.3))).toEqual([{ text: note }]);
    expect(sizeNotes({ ...SIZE, volumeMm3: null, onlyHere: false }, version('original', 0.3))).toEqual([]);
  });
  it('is each note of the server once, after the others', () => {
    expect(sizeNotes({ ...SIZE, overlapMm3: 4000 }, version('edited', 4.96, [RESIZED, BUILT_AGAIN, RESIZED]))).toEqual([
      { text: 'Up to 5.0 mm from the original, more than 1 mm. Compare it with the images.', warn: true },
      { text: 'Parts of this surface overlap: about 4.00 mL counts more than once in the volume.', warn: true },
      { text: RESIZED }, { text: BUILT_AGAIN },
    ]);
    expect(texts(null, version('edited', 0.6, 'no list'))).toEqual([]);
  });
});
