'use client';
import { useState } from 'react';
import { toast } from '@/components/ui/feedback';
import { saveFile, type DownloadedFile } from './api/client';
import { noteAuthError } from './auth';

/** Fetches a file and hands it to the browser. `busy` is the key of the one being prepared. */
export function useDownload() {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async (key: string, fetchFile: () => Promise<DownloadedFile>): Promise<boolean> => {
    setBusy(key);
    try {
      saveFile(await fetchFile());
      return true;
    } catch (cause) {
      noteAuthError(cause);
      toast.error('The file could not be prepared', cause);
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}
