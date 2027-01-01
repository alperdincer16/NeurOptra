/** Reviews of surfaces: the client is the real one, and what the server answers is given here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Mesh, Segmentation } from '@/lib/api/types';
import { resetCase, useCase } from './case';
import { resetPlan } from './plan';
import { goToReview } from './review';
import { reviewOf, reviewSurface, type ShownSurface } from './surface-review';
import { resetView, setView, view } from './view';

const REED = { id: 'reed', full_name: 'Dr. Reed' };
const LUND = { id: 'lund', full_name: 'Dr. Lund' };
const AT = '2026-01-05T09:00:00Z';
const tumor = (more: Partial<Mesh> = {}, current = 'v2'): Mesh => ({
  id: 'tumor', name: 'Tumor', plan_id: null, origin: 'imaging', segmentation_id: 'mask', review_status: 'unreviewed', changed_since_review: true, reviewed_by: null, reviewed_at: null, outdated: false,
  original_version: { id: 'v1', quality: {} }, current_version: { id: current, quality: {} }, version_count: 2, updated_at: '2026-01-05T08:00:00Z', ...more,
}) as unknown as Mesh;
const mask = (review_status: Segmentation['review_status']): Segmentation => ({ id: 'mask', review_status, reviewed_by: review_status === 'unreviewed' ? null : REED, reviewed_at: review_status === 'unreviewed' ? null : AT }) as Segmentation;
const approved = { review_status: 'approved' as const, changed_since_review: false, reviewed_by: LUND, reviewed_at: AT };

const HERE: ShownSurface = { base: 'v2', simulated: false, another: false, loaded: true };
const OF_THE_CASE = 'This step shows the structure changed or moved, not as it was reconstructed.';

beforeEach(() => {
  resetCase();
  resetPlan();
  resetView();
  vi.spyOn(toast, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('what is known about the review of a surface', () => {
  it('is that of its segmentation as long as nobody has corrected it', () => {
    const built = (review_status: Mesh['review_status']) => tumor({ review_status, changed_since_review: false }, 'v1');
    const shown = { ...HERE, base: 'v1' };
    expect(reviewOf(built('approved'), mask('approved'), shown)).toEqual({ status: 'approved', words: 'Approved', by: REED, at: AT, withMask: true, why: null });
    expect(reviewOf(built('rejected'), mask('rejected'), shown)).toMatchObject({ words: 'Rejected', by: REED });
    expect(reviewOf(built('unreviewed'), mask('unreviewed'), shown)).toMatchObject({ words: 'Unreviewed', by: null, at: null });
    // The mask was approved as what it is called, and the surface is called an artery
    const renamed = { ...built('unreviewed'), structure: 'arteries' };
    expect(reviewOf(renamed, { ...mask('approved'), structure: 'tumor' }, shown)).toEqual({ status: 'unreviewed', words: 'Approved as another structure', by: null, at: null, withMask: true, why: null });
    expect(reviewOf({ ...renamed, outdated: true }, { ...mask('approved'), structure: 'tumor' }, shown)).toMatchObject({ words: 'Unreviewed' });
    // The mask was approved again, and this surface shows an earlier one.
    expect(reviewOf({ ...built('unreviewed'), outdated: true }, mask('approved'), shown)).toMatchObject({ words: 'Unreviewed', by: null, at: null });
  });
  it('is its own once somebody has', () => {
    expect(reviewOf(tumor(), mask('approved'), HERE)).toEqual({ status: 'unreviewed', words: 'Changed since it was approved', by: null, at: null, withMask: false, why: null });
    expect(reviewOf(tumor(), mask('rejected'), HERE)).toMatchObject({ status: 'unreviewed', words: 'Changed since it was rejected' });
    expect(reviewOf(tumor({ changed_since_review: false }), mask('unreviewed'), HERE)).toMatchObject({ words: 'Unreviewed' });
    expect(reviewOf(tumor(approved), mask('approved'), HERE)).toEqual({ status: 'approved', words: 'Approved', by: LUND, at: AT, withMask: false, why: null });
  });
  it('is nothing for what is not from the images', () => {
    expect(reviewOf(tumor({ origin: 'imported', review_status: null }), undefined, HERE)).toBeNull();
    expect(reviewOf(tumor({ origin: 'simulation', review_status: 'unreviewed' }), undefined, HERE)).toBeNull();
  });
  it('does not hold for a correction that is on its way to the server, or for one that was undone and is still there', () => {
    const waiting = { status: 'unreviewed', words: 'Changed since it was approved', by: null, at: null, withMask: false, why: 'The last change of this surface is not stored yet.' };
    expect(reviewOf(tumor(approved), mask('approved'), { ...HERE, base: 'local-1' })).toEqual(waiting);
    expect(reviewOf(tumor({ review_status: 'approved' }, 'v1'), mask('approved'), { ...HERE, base: 'local-1' })).toEqual(waiting);
    expect(reviewOf(tumor(approved), mask('approved'), { ...HERE, base: 'v1' })).toMatchObject({ words: 'Approved', by: REED, withMask: true });
  });
  it('comes with the reason why it cannot be changed now', () => {
    const why = (mesh: Mesh, shown: Partial<ShownSurface>) => reviewOf(mesh, mask('approved'), { ...HERE, ...shown })!.why;
    expect(why(tumor(), { simulated: true })).toBe(OF_THE_CASE);
    expect(why(tumor(approved), { simulated: true })).toBe(OF_THE_CASE);
    expect(why(tumor(), { another: true })).toBe('This step shows another surface than the case has now.');
    expect(why(tumor(), { loaded: false })).toBe('This surface is not loaded.');
    expect(why(tumor({ outdated: true }), {})).toBe('A surface that is out of date cannot be approved.');
    // An approval can be taken back without another look at the surface.
    expect(why(tumor(approved), { loaded: false })).toBeNull();
  });
});

describe('approving a surface', () => {
  const sent: [string, string, unknown][] = [];
  function answer(...answers: [number, unknown][]): void {
    sent.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, { method = 'GET', body }: RequestInit = {}) => {
      sent.push([method, String(url).replace(/^.*\/api/, ''), body ? JSON.parse(String(body)) : null]);
      const [status, json] = answers.shift()!;
      return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
    }));
  }
  const here = (): Mesh => useCase.getState().meshes[0];

  it('names the version that was looked at, and shows what the server answers', async () => {
    useCase.setState({ meshes: [tumor()] });
    const stored = tumor({ ...approved, updated_at: AT });
    answer([200, stored]);
    await reviewSurface(here(), 'v2', 'approved');
    expect(sent).toEqual([['PATCH', '/meshes/tumor', { review_status: 'approved', reviewed_version_id: 'v2' }]]);
    expect(here()).toEqual(stored);
    answer([200, tumor({ updated_at: '2026-01-05T10:00:00Z' })]);
    await reviewSurface(here(), 'v2', 'unreviewed');
    expect(sent).toEqual([['PATCH', '/meshes/tumor', { review_status: 'unreviewed', reviewed_version_id: 'v2' }]]);
    expect(here()).toMatchObject({ review_status: 'unreviewed', reviewed_by: null });
    expect(toast.error).not.toHaveBeenCalled();
  });
  it('is refused when somebody else has changed it: their surface is shown, and it is not approved', async () => {
    useCase.setState({ meshes: [tumor()] });
    const theirs = tumor({ updated_at: AT }, 'v3');
    answer([409, { detail: 'This model was changed in the meantime. Look at it again before you review it.', code: 'version_conflict', current_version_id: 'v3' }], [200, theirs]);
    await reviewSurface(here(), 'v2', 'approved');
    expect(sent.map(([method, path]) => `${method} ${path}`)).toEqual(['PATCH /meshes/tumor', 'GET /meshes/tumor']);
    expect(here()).toEqual(theirs);
    expect(vi.mocked(toast.error).mock.calls).toEqual([['The review was not saved', 'Somebody has changed “Tumor” in the meantime. Compare the surface that the case has now with the images.']]);
  });
  it('says why it was refused otherwise, and leaves everything as it was', async () => {
    useCase.setState({ meshes: [tumor()] });
    const before = here();
    answer([403, { detail: 'This case is shared with you for viewing only. Ask its owner for permission to edit.', code: 'view_only' }]);
    await reviewSurface(before, 'v2', 'approved');
    expect(sent).toHaveLength(1);
    expect(here()).toBe(before);
    expect(toast.error).toHaveBeenCalledWith('The review was not saved', expect.objectContaining({ message: 'This case is shared with you for viewing only. Ask its owner for permission to edit.' }));
  });
});

describe('the way to what is not reviewed', () => {
  it('is the mask, or the surface once that was corrected', () => {
    setView({ mode: 'surgery', selectedMesh: null });
    goToReview('mask', tumor());
    expect(view()).toMatchObject({ mode: 'surgery', selectedMesh: 'tumor' });
    setView({ mode: 'segment', selectedMesh: null });
    goToReview('mask', tumor());
    expect(view()).toMatchObject({ mode: 'review', selectedMesh: 'tumor' });
    for (const surface of [undefined, tumor({}, 'v1'), tumor({ outdated: true })]) {
      setView({ mode: 'review', selectedMesh: null, selectedSegmentation: null });
      goToReview('mask', surface);
      expect(view()).toMatchObject({ mode: 'segment', selectedMesh: null, selectedSegmentation: 'mask' });
    }
  });
});
