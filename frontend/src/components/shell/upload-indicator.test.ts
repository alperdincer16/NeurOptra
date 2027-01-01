import { beforeEach, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { askBeforeLeaving } from '@/lib/leaving';
import { useUploads, type UploadView } from '@/lib/uploads';
import { UploadNotices } from './upload-indicator';

const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
// The component shows nothing. Here it only runs its effect.
vi.mock('react', async (original) => ({ ...(await original<object>()), useEffect: (run: () => void) => run(), useEffectEvent: (run: unknown) => run }));
vi.mock('@/components/ui', () => ({ toast: { success: vi.fn(), warn: vi.fn() } }));
vi.stubGlobal('window', { location: { pathname: '/cases/a/workstation' } });

beforeEach(() => void vi.clearAllMocks());

it.each<[string, Partial<UploadView>, 'success' | 'warn']>([['finished', { state: 'done' }, 'success'], ['failed', { state: 'failed' }, 'warn']])('the notice of an upload that has %s leads to its case as soon as the open page lets it', async (_how, end, kind) => {
  UploadNotices();
  const upload = { key: 'u', caseId: 'b', state: 'uploading', job: null, result: null, error: null } as unknown as UploadView;
  useUploads.setState({ uploads: [upload] });
  useUploads.setState({ uploads: [{ ...upload, ...end }] });
  const { action } = vi.mocked(toast[kind]).mock.calls.at(-1)![1] as { action: { label: string; run: () => void } };
  expect(action.label).toBe('Open case');
  let answer = Promise.withResolvers<boolean>();
  const stop = askBeforeLeaving(() => answer.promise);
  const press = async (ok: boolean) => {
    answer = Promise.withResolvers();
    action.run();
    expect(router.push).not.toHaveBeenCalled();
    answer.resolve(ok);
    await new Promise((resolve) => setTimeout(resolve));
  };
  await press(false);
  expect(router.push).not.toHaveBeenCalled();
  await press(true);
  expect(router.push.mock.calls).toEqual([['/cases/b']]);
  stop();
  action.run();
  await new Promise((resolve) => setTimeout(resolve));
  expect(router.push).toHaveBeenCalledTimes(2);
});
