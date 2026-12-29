import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Comment, Mesh, Plan, Vec3 } from '@/lib/api/types';
import { dropResources } from '@/lib/resource';
import { useCase } from '../state/case';
import { currentStage, openPlan, planData, resetPlan } from '../state/plan';
import { initialPlanData, insertStage } from '../state/plan-data';
import { resetView, setView, view } from '../state/view';
import { switchPlan } from '../state/workspace';
import { openComment } from './open-comment';

vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), toast: { info: vi.fn(), error: vi.fn() } }));
vi.mock('../state/workspace', () => ({ switchPlan: vi.fn(async () => true) }));

const POINT: Vec3 = [12.5, -30, 41];
const HERE: Vec3 = [1, 2, 3];
const tumor = { id: 'tumor', name: 'Tumor', plan_id: null, current_version: { id: 'tumor-v1' }, original_version: { id: 'tumor-v1' } } as unknown as Mesh;
const comment = (id: string, anchor: Comment['anchor']): Comment => ({ id, body: 'Look here', anchor }) as unknown as Comment;
/** What the server answers when it is asked for the comments of the case */
const listed = (...comments: Comment[]) => {
  const asked = vi.fn(async () => new Response(JSON.stringify(comments), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', asked);
  return asked;
};
const address = () => window.location.href;
const open = (id: string, signal = new AbortController().signal) => openComment('case', id, signal);

beforeEach(() => {
  resetPlan();
  resetView();
  const first = initialPlanData([tumor]);
  const data = insertStage(first, first.stages[0].id, 'Craniotomy', 'craniotomy');
  openPlan({ id: 'open', case_id: 'case', name: 'Pterional', revision: 1, data: { ...data, active_stage_id: data.stages[0].id } } as unknown as Plan, [tumor]);
  useCase.setState({ status: 'ready', meshes: [tumor], plans: [{ id: 'open', name: 'Pterional' }, { id: 'other', name: 'Subtemporal' }] as Plan[] });
  setView({ cursor: HERE });
  const location = { href: 'http://localhost/cases/case/workstation?plan=open&comment=c1' };
  vi.stubGlobal('window', { location, history: { replaceState: (_state: unknown, _title: string, url: URL) => void (location.href = url.href) }, setTimeout, clearTimeout });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});
afterEach(() => {
  dropResources('/cases/case');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  useCase.setState(useCase.getInitialState());
});

describe('the link of a comment', () => {
  it('shows the step and the point the comment was written about', async () => {
    const step = planData().stages.find((stage) => stage.name === 'Craniotomy')!;
    listed(comment('c0', null), comment('c1', { plan_id: 'open', stage_id: step.id, point: POINT }));
    await open('c1');
    expect(currentStage().id).toBe(step.id);
    expect(view().cursor).toEqual(POINT);
    expect(switchPlan).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('opens the plan of the comment when another one is open', async () => {
    listed(comment('c1', { plan_id: 'other', stage_id: 's7', point: POINT }));
    await open('c1');
    expect(switchPlan).toHaveBeenCalledExactlyOnceWith('other', 's7');
    expect(view().cursor).toEqual(POINT);
  });

  it('stays where it is when that plan is not opened', async () => {
    listed(comment('c1', { plan_id: 'other', stage_id: 's7', point: POINT }));
    vi.mocked(switchPlan).mockResolvedValueOnce(false);
    await open('c1');
    expect(view().cursor).toEqual(HERE);
  });

  it('says what no longer exists, and still shows the point', async () => {
    listed(comment('c1', { plan_id: 'deleted', stage_id: 's7', point: POINT }));
    await open('c1');
    expect(toast.info).toHaveBeenCalledExactlyOnceWith('About a plan that was deleted');
    expect(view().cursor).toEqual(POINT);
  });

  it('changes nothing for a comment that was deleted', async () => {
    const step = currentStage().id;
    listed(comment('c0', { point: POINT }));
    await open('c1');
    expect([currentStage().id, view().cursor]).toEqual([step, HERE]);
  });

  it('is taken out of the address, which keeps everything else', async () => {
    listed(comment('c1', { point: POINT }));
    await open('c1');
    expect(address()).toBe('http://localhost/cases/case/workstation?plan=open');
  });

  it('does nothing once the workstation was left', async () => {
    const left = new AbortController();
    const comments = listed(comment('c1', { point: POINT }));
    const opened = open('c1', left.signal);
    left.abort();
    await opened;
    expect(comments).toHaveBeenCalledTimes(1);
    expect(view().cursor).toEqual(HERE);
    // A case that could not be opened has nothing to show, and the message about it stays the only one.
    useCase.setState({ status: 'error' });
    await open('c1');
    expect(comments).toHaveBeenCalledTimes(1);
  });
});
