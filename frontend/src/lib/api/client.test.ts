import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, onSecondFactorNeeded, onSessionActivity, onSessionLost, request } from './client';

function answer(status: number, body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })));
}

describe('what the client tells the session about', () => {
  const lost = vi.fn();
  const factor = vi.fn();
  const activity = vi.fn();
  const stop = [onSessionLost(lost), onSecondFactorNeeded(factor), onSessionActivity(activity)];

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const spy of [lost, factor, activity]) spy.mockClear();
  });

  it('reports a session that has ended', async () => {
    answer(401, { detail: 'Your session has ended.', code: 'session_expired' });
    await expect(request('/cases')).rejects.toBeInstanceOf(ApiError);
    expect(lost).toHaveBeenCalledWith('session_expired');
    expect(factor).not.toHaveBeenCalled();
  });

  it('reports a session that now needs a second factor, without ending it', async () => {
    answer(401, { detail: 'Confirm your second factor.', code: 'mfa_required' });
    await expect(request('/plans/1', { method: 'PUT', json: {} })).rejects.toMatchObject({ status: 401, code: 'mfa_required' });
    expect(factor).toHaveBeenCalledTimes(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('keeps quiet about other refusals', async () => {
    answer(403, { detail: 'You may only view this case.', code: 'forbidden' });
    await expect(request('/cases/1')).rejects.toMatchObject({ status: 403 });
    expect(lost).not.toHaveBeenCalled();
    expect(factor).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
  });

  it('counts a foreground request as activity, and a background one not', async () => {
    answer(200, {});
    await request('/cases');
    expect(activity).toHaveBeenCalledTimes(1);
    await request('/jobs/1', { background: true });
    expect(activity).toHaveBeenCalledTimes(1);
    stop.forEach((off) => off());
  });
});
