import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, onSecondFactorNeeded, onSessionActivity, onSessionLost, request } from './client';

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

describe('a request that got no answer', () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  /** What a proxy says when it has lost the connection to the API */
  const lost = () => new Response('Internal Server Error', { status: 500, headers: { 'Content-Type': 'text/plain' } });
  const down = () => Promise.reject(new TypeError('Failed to fetch'));
  const answers = (...list: (() => Response | Promise<Response>)[]) => {
    const spy = vi.fn(async () => (list.shift() ?? down)());
    vi.stubGlobal('fetch', spy);
    return spy;
  };
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  /** The outcome after more time than any second try takes */
  const outcome = async (promise: Promise<Response>): Promise<unknown> => {
    const settled = promise.then((response) => response.status, (error: unknown) => (error instanceof ApiError ? error.code : (error as Error).name));
    await vi.advanceTimersByTimeAsync(5000);
    return settled;
  };

  it('is sent once more when it only reads', async () => {
    for (const first of [down, lost]) {
      const spy = answers(first, () => json(200, {}));
      expect(await outcome(request('/mesh-versions/1/geometry'))).toBe(200);
      expect(spy).toHaveBeenCalledTimes(2);
    }
  });

  it('fails when the second try gets no answer either', async () => {
    const spy = answers(down, down, () => json(200, {}));
    expect(await outcome(request('/cases/1'))).toBe('network_error');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('is never repeated when it changes something', async () => {
    for (const [method, first, code] of [['POST', down, 'network_error'], ['PUT', lost, 'http_500'], ['DELETE', down, 'network_error']] as const) {
      const spy = answers(first, () => json(200, {}));
      expect(await outcome(request('/plans/1', { method }))).toBe(code);
      expect(spy).toHaveBeenCalledTimes(1);
    }
  });

  it('is not repeated when the API itself reported the failure, or nobody waits for it any more', async () => {
    const refused = answers(() => json(500, { detail: 'Something failed.', code: 'internal_error' }));
    expect(await outcome(request('/cases/1'))).toBe('internal_error');
    expect(refused).toHaveBeenCalledTimes(1);

    const stop = new AbortController();
    const spy = answers(() => {
      stop.abort();
      return Promise.reject(new DOMException('Aborted', 'AbortError'));
    });
    expect(await outcome(request('/cases/1', { signal: stop.signal }))).toBe('AbortError');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('the picture of a case', () => {
  afterEach(() => vi.unstubAllGlobals());
  const item = { id: 'case-1', updated_at: '2026-01-05T08:00:00Z' };
  const picture = new Blob(['png'], { type: 'image/png' });
  const answered = (status: number) => vi.stubGlobal('fetch', vi.fn(async () => new Response(status === 204 ? null : '{"detail":"Not now.","code":"unavailable"}', { status, headers: { 'Content-Type': 'application/json' } })));

  it('has a new address once another one was stored, although the case keeps its date', async () => {
    const before = api.cases.thumbnailUrl(item);
    answered(500);
    await expect(api.cases.saveThumbnail(item.id, picture)).rejects.toBeInstanceOf(ApiError);
    expect(api.cases.thumbnailUrl(item)).toBe(before);
    answered(204);
    await api.cases.saveThumbnail(item.id, picture);
    const after = api.cases.thumbnailUrl(item);
    await api.cases.saveThumbnail(item.id, picture);
    expect(new Set([before, after, api.cases.thumbnailUrl(item)]).size).toBe(3);
    expect(api.cases.thumbnailUrl({ ...item, id: 'case-2' })).toBe(before.replace('case-1', 'case-2'));
  });
});
