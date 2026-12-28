'use client';
/**
 * Resumable uploads (docs/API.md, section 5).
 *
 * One transfer per upload, kept outside of React, so that it goes on while the user moves around
 * in the application. Files are sent in parts, several at a time, each with its checksum. A lost
 * connection only delays them: the transfer waits, longer after every failure, and goes on by
 * itself. After a reload the browser no longer has the files; the server still knows which parts
 * arrived, so choosing the same files again continues the upload.
 *
 * Between page loads only the opaque ids of the upload, its case and its user are remembered.
 * File names can contain patient names and therefore never go into the browser's storage.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui/feedback';
import { api, ApiError, request, waitForJob } from './api/client';
import type { IngestResult, Job, Upload, UploadOptions } from './api/types';
import { useAuth } from './auth';
import { baseName, type PickedFile } from './files';
import { refreshResources } from './resource';

export type UploadState =
  | 'starting'
  | 'uploading'
  /** The connection was lost; the next attempt is scheduled */
  | 'waiting'
  | 'paused'
  /** Everything has arrived; the server is asked to begin */
  | 'finishing'
  /** The server reads the files */
  | 'processing'
  | 'done'
  | 'failed';

export interface TransferFile { name: string; size: number; sent: number }

/** What the interface shows. Replaced as a whole a few times per second; `files` stays the same array. */
export interface UploadView {
  key: number;
  id: string | null;
  caseId: string;
  state: UploadState;
  files: TransferFile[];
  totalBytes: number;
  sentBytes: number;
  filesDone: number;
  /** Bytes per second over the last seconds */
  speed: number | null;
  /** Time of the next attempt while waiting */
  retryAt: number | null;
  error: string | null;
  /** How a failed transfer can go on: from where it stopped, or after the files were chosen again */
  recovery: 'retry' | 'choose_again' | null;
  job: Job | null;
  result: IngestResult | null;
  /** The user wanted to keep identifying fields, but the policy of an institution does not allow it */
  mustDeidentify: boolean;
}

export const useUploads = create<{ uploads: UploadView[] }>(() => ({ uploads: [] }));

const PARALLEL = 4;
const PUBLISH_MS = 200;
const MAX_WAIT_MS = 30_000;
const MAX_SERVER_ERRORS = 8;

interface Part { file: number; index: number; attempts: number }

const transfers = new Map<number, Transfer>();
let counter = 0;

const running = (state: UploadState) => state === 'starting' || state === 'uploading' || state === 'waiting' || state === 'finishing';
export const isTransferring = (view: UploadView): boolean => running(view.state) || view.state === 'paused';
/** Whether the rest could still be sent, because nothing is over yet or it only stopped. The server keeps what has arrived. */
export const canContinue = ({ state, recovery }: Pick<UploadView, 'state' | 'recovery'>): boolean => running(state) || state === 'paused' || (state === 'failed' && recovery !== null);

async function sha256(data: ArrayBuffer): Promise<string | null> {
  // Only offered on HTTPS and localhost. Without it the server still checks the length.
  if (!globalThis.crypto?.subtle) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

class Transfer {
  readonly key = ++counter;
  readonly userId = useAuth.getState().auth?.user?.id ?? '';
  readonly files: TransferFile[];
  private state: UploadState = 'starting';
  private server: Upload | null = null;
  private queue: Part[] = [];
  private active = new Map<Part, AbortController>();
  private failures = 0;
  private incomplete = 0;
  private retryAt: number | null = null;
  private retryTimer = 0;
  private publishTimer = 0;
  private error: string | null = null;
  private recovery: UploadView['recovery'] = null;
  private job: Job | null = null;
  private result: IngestResult | null = null;
  private samples: { at: number; bytes: number }[] = [];
  private sentBytes = 0;
  private filesDone = 0;
  private removed = false;
  /** Paused by the end of the session, not by the user */
  private signedOut = false;
  private readonly stopWatching = new AbortController();

  constructor(readonly caseId: string, private sources: (File | null)[], names: { name: string; size: number }[], private readonly options: UploadOptions) {
    this.files = names.map(({ name, size }) => ({ name, size, sent: 0 }));
    transfers.set(this.key, this);
    this.publish();
  }

  // ------------------------------------------------------------ what the interface may do

  /** Registers the files with the server and begins. */
  async start(): Promise<void> {
    this.setState('starting');
    this.error = null;
    try {
      const upload = await api.uploads.create(this.caseId, this.files.map(({ name, size }) => ({ name, size })), this.options);
      if (this.removed) {
        void deleteReceived(upload.id).catch(() => undefined); // canceled meanwhile, and nothing has arrived yet
        return;
      }
      this.adopt(upload);
      this.setState('uploading');
      this.pump();
    } catch (cause) {
      this.fail(cause instanceof Error ? cause.message : 'The upload could not be started.', 'retry');
    }
  }

  /** Goes on with an upload the server already knows. */
  continueWith(upload: Upload): void {
    this.adopt(upload);
    this.setState('uploading');
    this.pump();
  }

  pause(): void {
    if (this.state !== 'uploading' && this.state !== 'waiting') return;
    this.setState('paused');
    this.stopParts();
  }

  resume(): void {
    if (this.state === 'failed' && !this.server) {
      void this.start();
      return;
    }
    if (this.state !== 'paused' && this.state !== 'waiting' && this.state !== 'failed') return;
    window.clearTimeout(this.retryTimer);
    this.error = null;
    this.signedOut = false;
    this.failures = 0;
    this.setState('uploading');
    this.pump();
  }

  /** Gives up the files but not the parts on the server. The upload then counts as interrupted. */
  detach(): void {
    this.removed = true;
    this.stopParts();
    window.clearTimeout(this.retryTimer);
    window.clearTimeout(this.publishTimer);
    this.stopWatching.abort();
    transfers.delete(this.key);
    useUploads.setState(({ uploads }) => ({ uploads: uploads.filter((view) => view.key !== this.key) }));
  }

  /** Takes it off the list. What the server has received so far is deleted. If that fails, it says so, and the upload stays, but paused. */
  async remove(): Promise<void> {
    if (this.server && canContinue({ state: this.state, recovery: this.recovery })) {
      this.pause(); // nothing more may arrive meanwhile
      try {
        await deleteReceived(this.server.id);
      } catch (cause) {
        toast.error(NOT_DELETED, cause);
        // Somebody who may no longer change the case can do nothing more about it. The files expire by themselves.
        if (!(cause instanceof ApiError && cause.status === 403)) return;
      }
    }
    this.detach();
  }

  get isRunning(): boolean {
    return running(this.state);
  }
  get uploadId(): string | null {
    return this.server?.id ?? null;
  }

  connectionReturned(): void {
    if (this.state === 'waiting') this.resume();
  }
  sessionEnded(): void {
    if (this.state !== 'uploading' && this.state !== 'waiting') return;
    this.signedOut = true;
    this.pause();
    this.error = 'You were signed out. The upload goes on after you sign in again.';
    this.publish();
  }
  sessionStarted(): void {
    if (!this.signedOut) return;
    this.signedOut = false;
    if (this.state === 'processing' && this.job) void this.track(this.job.id);
    else this.resume();
  }

  // -------------------------------------------------------------------------- the work

  /** Takes over the server's list of files and queues every part that has not arrived. */
  private adopt(upload: Upload): void {
    this.server = upload;
    remember({ id: upload.id, caseId: this.caseId, userId: this.userId });
    this.queue = [];
    this.sentBytes = 0;
    this.filesDone = 0;
    upload.files.forEach((file, position) => {
      const received = new Set(file.received);
      let sent = 0;
      for (let index = 0; index < file.chunks; index += 1) {
        const size = this.partSize(position, index);
        if (received.has(index)) sent += size;
        else this.queue.push({ file: position, index, attempts: 0 });
      }
      this.files[position].sent = sent;
      this.sentBytes += sent;
      if (sent >= file.size) this.filesDone += 1;
    });
    this.samples = [];
  }

  private partSize(file: number, index: number): number {
    const chunk = this.server?.chunk_size ?? 1;
    return Math.min(chunk, this.files[file].size - index * chunk);
  }

  private pump(): void {
    if (this.state !== 'uploading' || this.removed) return;
    while (this.active.size < PARALLEL) {
      const part = this.queue.shift();
      if (!part) break;
      void this.send(part);
    }
    if (!this.active.size && !this.queue.length) void this.finish();
  }

  private async send(part: Part): Promise<void> {
    const upload = this.server;
    const source = this.sources[part.file];
    if (!upload || !source) return;
    const abort = new AbortController();
    this.active.set(part, abort);
    const size = this.partSize(part.file, part.index);
    const from = part.index * upload.chunk_size;
    try {
      let data: ArrayBuffer;
      try {
        data = await source.slice(from, from + size).arrayBuffer();
      } catch {
        throw new UnreadableFile(this.files[part.file].name);
      }
      const checksum = await sha256(data);
      abort.signal.throwIfAborted();
      await request(`/uploads/${upload.id}/files/${upload.files[part.file].id}/chunks/${part.index}`, {
        method: 'PUT',
        body: data,
        headers: { 'Content-Type': 'application/octet-stream', ...(checksum ? { 'X-Chunk-SHA256': checksum } : {}) },
        signal: abort.signal,
      });
      this.active.delete(part);
      this.failures = 0;
      this.arrived(part, size);
      this.pump();
    } catch (cause) {
      this.active.delete(part);
      if (abort.signal.aborted) return; // stopParts() has put it back already
      this.queue.unshift(part);
      this.stumble(part, cause);
    }
  }

  private arrived(part: Part, size: number): void {
    const file = this.files[part.file];
    file.sent += size;
    if (file.sent >= file.size) this.filesDone += 1;
    this.sentBytes += size;
    const now = Date.now();
    this.samples.push({ at: now, bytes: this.sentBytes });
    while (this.samples.length > 2 && now - this.samples[0].at > 10_000) this.samples.shift();
    this.publishSoon();
  }

  /** Decides what a failed part means for the whole upload. */
  private stumble(part: Part, cause: unknown): void {
    if (this.state !== 'uploading') return;
    if (cause instanceof UnreadableFile) {
      this.fail(cause.message, 'choose_again');
      return;
    }
    if (!(cause instanceof ApiError)) {
      this.fail('Something went wrong in the browser while sending a file.', 'retry');
      return;
    }
    if (cause.status === 401) return; // the session ended: see sessionEnded()
    if (cause.status === 404 || cause.status === 410) {
      this.fail('The server no longer knows this upload. Unfinished uploads are kept for a limited time only. Choose the files again to start over.', null);
      forget(this.server?.id ?? '');
      return;
    }
    if (cause.code === 'checksum_mismatch' && ++part.attempts < 4) {
      this.pump(); // damaged on the way: send it again
      return;
    }
    const temporary = cause.status === 0 || cause.status === 408 || cause.status === 429 || cause.status >= 500;
    this.failures += 1;
    // Without a connection nothing is lost by trying for as long as the page is open.
    if (!temporary || (cause.status !== 0 && this.failures > MAX_SERVER_ERRORS)) {
      this.fail(cause.message, 'retry');
      return;
    }
    const wait = Math.min(MAX_WAIT_MS, 1000 * 2 ** Math.min(this.failures - 1, 6)) * (0.75 + Math.random() / 2);
    this.stopParts();
    this.retryAt = Date.now() + wait;
    this.error = cause.status === 0 ? 'The connection was lost.' : cause.message;
    this.setState('waiting');
    this.retryTimer = window.setTimeout(() => {
      if (this.state !== 'waiting') return;
      this.error = null;
      this.setState('uploading');
      this.pump();
    }, wait);
  }

  private stopParts(): void {
    for (const [part, abort] of this.active) {
      abort.abort();
      this.queue.unshift(part);
    }
    this.active.clear();
    this.samples = [];
  }

  private async finish(): Promise<void> {
    const upload = this.server;
    if (!upload) return;
    this.setState('finishing');
    try {
      this.job = await api.uploads.complete(upload.id);
      forget(upload.id);
      this.sources = []; // the browser may let go of the files
      this.setState('processing');
      void refreshResources(`/cases/${this.caseId}`);
      void this.track(this.job.id);
    } catch (cause) {
      if (this.removed) return;
      const answer = cause instanceof ApiError ? cause : null;
      if (answer?.code === 'incomplete_upload' && ++this.incomplete < 4) {
        // The server's list decides, whatever this side believes to have sent.
        try {
          this.continueWith(await api.uploads.get(upload.id));
          return;
        } catch {
          // Reported below as what it is: an upload that could not be completed
        }
      }
      if (answer?.status === 0) {
        this.state = 'uploading'; // nothing is left to send, so the next attempt ends up here again
        this.stumble({ file: 0, index: 0, attempts: 0 }, answer);
        return;
      }
      this.fail(answer?.message ?? 'The upload could not be completed.', 'retry');
    }
  }

  /** Follows the import on the server until it ends. */
  private async track(jobId: string): Promise<void> {
    try {
      const ended = await waitForJob(jobId, (update) => { this.job = update; this.publish(); }, this.stopWatching.signal);
      if (this.removed) return;
      if (ended.status === 'done') {
        this.result = ended.result as unknown as IngestResult;
        this.setState('done');
      } else {
        this.fail(ended.status === 'cancelled' ? 'The import was canceled.' : (ended.error ?? 'The server could not import the files.'), null);
      }
      void refreshResources(`/cases/${this.caseId}`, '/cases?', '/cases/facets', '/account/storage');
    } catch (cause) {
      if (this.removed) return;
      // The import goes on without this browser; it is only no longer allowed to watch.
      if (cause instanceof ApiError && cause.status === 401) this.signedOut = true;
      else this.fail('The connection to the server was lost while it was importing the files. The import goes on there; reload the page to see its result.', null);
    }
  }

  private fail(message: string, recovery: UploadView['recovery']): void {
    this.stopParts();
    this.error = message;
    this.recovery = recovery;
    this.setState('failed');
  }

  // ------------------------------------------------------------------------ publishing

  private setState(state: UploadState): void {
    this.state = state;
    if (state !== 'waiting') this.retryAt = null;
    if (state === 'uploading') this.samples = [{ at: Date.now(), bytes: this.sentBytes }];
    this.publish();
  }

  private publishSoon(): void {
    this.publishTimer ||= window.setTimeout(() => this.publish(), PUBLISH_MS);
  }

  private publish(): void {
    window.clearTimeout(this.publishTimer);
    this.publishTimer = 0;
    if (this.removed) return;
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const seconds = first && last ? (last.at - first.at) / 1000 : 0;
    const view: UploadView = {
      key: this.key,
      id: this.server?.id ?? null,
      caseId: this.caseId,
      state: this.state,
      files: this.files,
      totalBytes: this.files.reduce((sum, file) => sum + file.size, 0),
      sentBytes: this.sentBytes,
      filesDone: this.filesDone,
      speed: this.state === 'uploading' && seconds > 1 ? (last.bytes - first.bytes) / seconds : null,
      retryAt: this.retryAt,
      error: this.error,
      recovery: this.recovery,
      job: this.job,
      result: this.result,
      mustDeidentify: !this.options.deidentify && (this.server?.options.deidentify ?? false),
    };
    useUploads.setState(({ uploads }) => ({
      uploads: uploads.some((other) => other.key === this.key) ? uploads.map((other) => (other.key === this.key ? view : other)) : [...uploads, view],
    }));
  }
}

class UnreadableFile extends Error {
  constructor(name: string) {
    super(`${baseName(name)} can no longer be read. It was moved, renamed or changed since you chose it. What has arrived is kept.`);
  }
}

// ------------------------------------------------------------------------------ public functions

export function startUpload(caseId: string, picked: PickedFile[], options: UploadOptions): void {
  const transfer = new Transfer(caseId, picked.map(({ file }) => file), picked.map(({ file, path }) => ({ name: path, size: file.size })), options);
  void transfer.start();
}

export const pauseUpload = (key: number): void => transfers.get(key)?.pause();
export const resumeUpload = (key: number): void => transfers.get(key)?.resume();
export const removeUpload = (key: number): Promise<void> => transfers.get(key)?.remove() ?? Promise.resolve();
export const detachUpload = (key: number): void => transfers.get(key)?.detach();

/**
 * Finds the files of an interrupted upload among newly chosen ones: by path and size, or by name
 * and size alone when that is unambiguous, because the same folder can be opened at another level.
 */
export function matchFiles(upload: Upload, picked: PickedFile[]): { sources: (File | null)[]; missing: string[] } {
  const byPath = new Map(picked.map((item) => [`${item.path}\n${item.file.size}`, item.file]));
  const byName = new Map<string, File | null>();
  for (const { file, path } of picked) {
    const key = `${baseName(path)}\n${file.size}`;
    byName.set(key, byName.has(key) ? null : file);
  }
  const missing: string[] = [];
  const sources = upload.files.map((item) => {
    const complete = item.received.length >= item.chunks;
    const file = byPath.get(`${item.name}\n${item.size}`) ?? byName.get(`${baseName(item.name)}\n${item.size}`) ?? null;
    if (!file && !complete) missing.push(item.name);
    return file;
  });
  return { sources, missing };
}

export function resumeInterrupted(upload: Upload, sources: (File | null)[]): void {
  new Transfer(upload.case_id, sources, upload.files, upload.options).continueWith(upload);
}

/** Deletes what the server has received. If that fails, it says so, and the upload stays an interrupted one. */
export async function discardInterrupted(id: string): Promise<void> {
  await deleteReceived(id).catch((cause: unknown) => toast.error(NOT_DELETED, cause));
}

/** Whether this browser still remembers an upload that no transfer of this window goes on with. */
export const isInterrupted = (id: string): boolean =>
  remembered().some((item) => item.id === id) && ![...transfers.values()].some((transfer) => transfer.uploadId === id);

const NOT_DELETED = 'The files were not deleted from the server';

async function deleteReceived(id: string): Promise<void> {
  try {
    await api.uploads.abort(id);
  } catch (cause) {
    // Nothing is left to delete of an upload that the server no longer knows.
    if (!(cause instanceof ApiError && (cause.status === 404 || cause.status === 410))) throw cause;
  }
  forget(id);
}

/** Uploads of this case that a reload or a closed window cut off and that the server still keeps. */
export async function findInterrupted(caseId: string): Promise<Upload[]> {
  const userId = useAuth.getState().auth?.user?.id;
  const known = new Set([...transfers.values()].map((transfer) => transfer.uploadId));
  const candidates = remembered().filter((item) => item.caseId === caseId && item.userId === userId && !known.has(item.id));
  const found = await Promise.all(candidates.map(async ({ id }) => {
    if (await runsInAnotherTab(id)) return null;
    try {
      const upload = (await (await request(`/uploads/${id}`, { background: true })).json()) as Upload;
      if (upload.status === 'receiving') return upload;
      forget(id);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) forget(id);
    }
    return null;
  }));
  return found.filter((upload) => upload !== null);
}

// ------------------------------------------------------------------------------ between page loads

interface Remembered { id: string; caseId: string; userId: string }
const STORAGE_KEY = 'neuroptra.uploads';

function remembered(): Remembered[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(list) ? (list as Remembered[]).filter((item) => typeof item?.id === 'string') : [];
  } catch {
    return [];
  }
}
function store(list: Remembered[]): void {
  try {
    if (list.length) localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(-20)));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage is blocked: uploads work, only the offer to continue after a reload is missing.
  }
}
const remember = (item: Remembered) => store([...remembered().filter((other) => other.id !== item.id), item]);
const forget = (id: string) => store(remembered().filter((other) => other.id !== id));

// ------------------------------------------------------------------------------ the rest of the browser

type TabMessage = { type: 'who'; id: string } | { type: 'mine'; id: string };
const channel = typeof window !== 'undefined' && 'BroadcastChannel' in window ? new BroadcastChannel('neuroptra.uploads') : null;

function runsInAnotherTab(id: string): Promise<boolean> {
  if (!channel) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (answer: boolean) => {
      window.clearTimeout(timer);
      channel.removeEventListener('message', listen);
      resolve(answer);
    };
    const listen = ({ data }: MessageEvent<TabMessage>) => {
      if (data.type === 'mine' && data.id === id) finish(true);
    };
    const timer = window.setTimeout(() => finish(false), 250);
    channel.addEventListener('message', listen);
    channel.postMessage({ type: 'who', id } satisfies TabMessage);
  });
}

if (typeof window !== 'undefined') {
  channel?.addEventListener('message', ({ data }: MessageEvent<TabMessage>) => {
    if (data.type === 'who' && [...transfers.values()].some((transfer) => transfer.uploadId === data.id)) {
      channel.postMessage({ type: 'mine', id: data.id } satisfies TabMessage);
    }
  });
  window.addEventListener('online', () => transfers.forEach((transfer) => transfer.connectionReturned()));
  window.addEventListener('beforeunload', (event) => {
    if ([...transfers.values()].some((transfer) => transfer.isRunning)) event.preventDefault();
  });
  useAuth.subscribe(({ auth }, { auth: before }) => {
    if (auth === before) return;
    const userId = auth?.status === 'authenticated' ? auth.user?.id : null;
    for (const transfer of [...transfers.values()]) {
      if (!userId) transfer.sessionEnded();
      else if (transfer.userId === userId) transfer.sessionStarted();
      else {
        transfer.detach(); // somebody else signed in: nothing of the previous person may remain visible
      }
    }
  });
}
