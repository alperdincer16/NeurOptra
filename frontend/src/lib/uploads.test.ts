import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToasts } from '@/components/ui/feedback';
import type { Upload } from './api/types';
import { detachUpload, discardInterrupted, isInterrupted, removeUpload, resumeUpload, startUpload, useUploads } from './uploads';

const upload = {
  id: 'u1', case_id: 'c1', status: 'receiving', chunk_size: 4, options: { deidentify: true }, expires_at: '2026-01-12T08:00:00Z',
  files: [{ id: 'f1', name: 'a.nii', size: 4, chunks: 1, received: [] }, { id: 'f2', name: 'b.nii', size: 4, chunks: 1, received: [] }],
} as unknown as Upload;

const refusal = (status: number, detail: string) => () => Response.json({ code: 'refused', detail }, { status });
const deleted = () => new Response(null, { status: 204 });
/** What the server answers to the deletion of an upload and to its parts, and what it was asked in all. */
let deletion: () => Response = deleted;
let part: (() => Response) | null = null;
const asked: string[] = [];
const server = async (url: string, { method, signal }: RequestInit): Promise<Response> => {
  asked.push(`${method} ${url}`);
  if (method === 'POST') return Response.json(upload, { status: 201 });
  if (method === 'DELETE') return deletion();
  if (part) return part();
  // A part stays on its way until it is called back.
  return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))));
};

const views = () => useUploads.getState().uploads;
const messages = () => useToasts.getState().items.map(({ title, description }) => [title, description]);
const partsSent = () => asked.filter((request) => request.startsWith('PUT')).length;

function start(): number {
  startUpload('c1', upload.files.map(({ name }) => ({ file: new File(['data'], name), path: name })), upload.options);
  return views()[0].key;
}
/** An upload whose two files are on their way. */
async function begin(): Promise<number> {
  const key = start();
  await vi.waitFor(() => expect(partsSent()).toBe(part ? 1 : 2)); // after a refused part nothing more is sent
  return key;
}

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) });
  vi.stubGlobal('window', { setTimeout, clearTimeout });
  vi.stubGlobal('fetch', server);
  deletion = deleted;
  part = null;
  asked.length = 0;
  useToasts.setState({ items: [] });
});
afterEach(() => {
  views().forEach(({ key }) => detachUpload(key));
  vi.unstubAllGlobals();
});

describe('canceling an upload', () => {
  it('deletes what has arrived and takes it off the list', async () => {
    await removeUpload(await begin());
    expect(asked.at(-1)).toBe('DELETE /api/uploads/u1');
    expect(views()).toEqual([]);
    expect(isInterrupted('u1')).toBe(false);
    expect(messages()).toEqual([]);
  });

  it('keeps it when the server did not delete it, says why, and sends nothing more', async () => {
    deletion = refusal(503, 'The server is being restarted.');
    const key = await begin();
    await removeUpload(key);
    expect(views()).toMatchObject([{ key, state: 'paused' }]);
    expect(messages()).toEqual([['The files were not deleted from the server', 'The server is being restarted.']]);
    expect(partsSent()).toBe(2);

    // Both ways out are open: to go on after all, or to try again.
    resumeUpload(key);
    await vi.waitFor(() => expect(partsSent()).toBe(4));
    deletion = deleted;
    await removeUpload(key);
    expect(views()).toEqual([]);
  });

  it('leaves one that had stopped as it was', async () => {
    part = refusal(403, 'This case is archived.');
    deletion = refusal(503, 'The server is being restarted.');
    const key = await begin();
    const stopped = { key, state: 'failed', error: 'This case is archived.', recovery: 'retry' };
    await vi.waitFor(() => expect(views()).toMatchObject([stopped]));
    await removeUpload(key);
    expect(views()).toMatchObject([stopped]);
    expect(messages()).toHaveLength(1);
  });

  it('keeps it without a connection as well', async () => {
    deletion = () => { throw new TypeError('Failed to fetch'); };
    const key = await begin();
    await removeUpload(key);
    expect(views()).toMatchObject([{ key, state: 'paused' }]);
    expect(messages()).toEqual([['The files were not deleted from the server', 'The server cannot be reached. Check the connection.']]);
  });

  it('leaves nothing behind either while the server still prepares it', async () => {
    await removeUpload(start());
    expect(views()).toEqual([]);
    await vi.waitFor(() => expect(asked).toEqual(['POST /api/cases/c1/uploads', 'DELETE /api/uploads/u1']));
    expect(isInterrupted('u1')).toBe(false);
  });

  it('takes it off the list when the server has nothing left of it', async () => {
    deletion = refusal(404, 'This upload does not exist.');
    await removeUpload(await begin());
    expect(views()).toEqual([]);
    expect(messages()).toEqual([]);
  });

  it('asks the server for nothing when the upload is over', async () => {
    part = refusal(410, 'This upload was not continued in time. Start a new one.');
    const key = await begin();
    await vi.waitFor(() => expect(views()).toMatchObject([{ state: 'failed', recovery: null }]));
    await removeUpload(key);
    expect(views()).toEqual([]);
    expect(asked.filter((request) => request.startsWith('DELETE'))).toEqual([]);
  });

  it('leaves no card without a way out to somebody who may no longer change the case', async () => {
    deletion = refusal(403, 'This case is shared with you for viewing only.');
    await removeUpload(await begin());
    expect(messages()).toEqual([['The files were not deleted from the server', 'This case is shared with you for viewing only.']]);
    expect(views()).toEqual([]);
  });
});

describe('discarding an interrupted upload', () => {
  /** One that this browser remembers and does not go on with. */
  const interrupt = async () => detachUpload(await begin());

  it('forgets it once the server has deleted it', async () => {
    await interrupt();
    expect(isInterrupted('u1')).toBe(true);
    await discardInterrupted('u1');
    expect(isInterrupted('u1')).toBe(false);
    expect(messages()).toEqual([]);
  });

  it('remembers it when the server did not, and says why', async () => {
    deletion = refusal(503, 'The server is being restarted.');
    await interrupt();
    await discardInterrupted('u1');
    expect(isInterrupted('u1')).toBe(true);
    expect(messages()).toEqual([['The files were not deleted from the server', 'The server is being restarted.']]);
  });
});
