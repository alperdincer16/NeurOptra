/**
 * The review of a surface. One that was built from a segmentation is reviewed with it. One that a person corrected since is
 * approved as it is, in the version that the reviewer had on the screen.
 */
import { toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, MeshVersion, PersonRef, ReviewStatus, Segmentation } from '@/lib/api/types';
import { isBuilt, updateMesh, withSurface } from './case';
import { sayUnsaved } from './corrections';

export interface SurfaceReview {
  status: ReviewStatus;
  words: string;
  by: PersonRef | null;
  at: string | null;
  /** It is the review of the segmentation that the surface was built from */
  withMask: boolean;
  /** Why the surface itself cannot be approved now, or its approval withdrawn */
  why: string | null;
}
/** What a step shows of a structure */
export interface ShownSurface {
  /** The version that counts as the reconstruction for the plan: the one the case has, or a correction on its way there */
  base: string | null;
  /** Changed or moved by the plan */
  simulated: boolean;
  /** An earlier reconstruction, or one that somebody else has replaced */
  another: boolean;
  loaded: boolean;
}

const WORDS: Record<ReviewStatus, string> = { unreviewed: 'Unreviewed', approved: 'Approved', rejected: 'Rejected' };
/** What is known about the review of a structure, whose segmentation is `mask`. Null for what has none: imported models and what a plan has made. */
export function reviewOf(mesh: Mesh, mask: Segmentation | undefined, { base, simulated, another, loaded }: ShownSurface): SurfaceReview | null {
  if (mesh.origin === 'simulation' || !mesh.review_status) return null;
  const storing = base !== null && base !== mesh.current_version.id;
  const record = storing ? withSurface(mesh, { id: base } as MeshVersion, mask) : mesh;
  const status = record.review_status!;
  const withMask = isBuilt(record);
  const { reviewed_by: by, reviewed_at: at } = withMask && mask && mask.review_status === status ? mask : record;
  const approved = status === 'approved';
  return {
    status, by, at, withMask,
    words: record.changed_since_review ? `Changed since it was ${mask?.review_status === 'rejected' ? 'rejected' : 'approved'}`
      : withMask && status === 'unreviewed' && !mesh.outdated && mask?.review_status === 'approved' && mask.structure !== mesh.structure ? 'Approved as another structure'
      : WORDS[status],
    why: simulated ? 'This step shows the structure changed or moved, not as it was reconstructed.'
      : another ? 'This step shows another surface than the case has now.'
      : storing ? 'The last change of this surface is not stored yet.'
      : approved ? null
      : mesh.outdated ? 'A surface that is out of date cannot be approved.'
      : loaded ? null : 'This surface is not loaded.',
  };
}

/** Stores what a person says about the version that they have looked at. The server takes it only while the case has that one. */
export async function reviewSurface(mesh: Mesh, versionId: string, review_status: 'approved' | 'unreviewed'): Promise<void> {
  try {
    updateMesh(await api.meshes.update(mesh.id, { review_status, reviewed_version_id: versionId }));
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'version_conflict')) return sayUnsaved(mesh, error, 'The review', (now) => now.review_status === review_status);
    await api.meshes.get(mesh.id).then(updateMesh, () => undefined);
    toast.error('The review was not saved', `Somebody has changed “${mesh.name}” in the meantime. Compare the surface that the case has now with the images.`);
  }
}
