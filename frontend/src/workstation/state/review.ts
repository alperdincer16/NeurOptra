/** What nobody has compared with the images yet, or what somebody found to be wrong, and the way to look at it. */
import type { Mesh, ReviewStatus } from '@/lib/api/types';
import { plural } from '@/lib/format';
import { chooseMode } from '../tools/choose';
import { isBuilt } from './case';
import { setView, view } from './view';

/** A segmentation, or a surface built from one. What a plan has made has no review: nothing in the images shows it. */
interface Reviewable { review_status: ReviewStatus | null }
export interface Unconfirmed<T> { open: T[]; rejected: T[] }

export const unconfirmed = <T extends Reviewable>(items: T[]): Unconfirmed<T> => ({
  open: items.filter((item) => item.review_status === 'unreviewed'),
  rejected: items.filter((item) => item.review_status === 'rejected'),
});

/** "2 structures not reviewed, 1 structure rejected"; empty when somebody has approved all of them */
export const unconfirmedWords = ({ open, rejected }: Unconfirmed<unknown>): string => [
  open.length > 0 && `${plural(open.length, 'structure')} not reviewed`,
  rejected.length > 0 && `${plural(rejected.length, 'structure')} rejected`,
].filter(Boolean).join(', ');

/**
 * Shows where a segmentation can be compared with the images and approved. With a surface that was corrected since it was
 * built, it shows that one: it is not reviewed with its segmentation any more, but in the panel of the structure.
 */
export function goToReview(segmentationId: string | null, surface?: Mesh): void {
  if (surface && !surface.outdated && !isBuilt(surface)) {
    if (view().mode === 'segment') chooseMode('review');
    return setView({ selectedMesh: surface.id });
  }
  chooseMode('segment');
  setView({ selectedSegmentation: segmentationId });
}
