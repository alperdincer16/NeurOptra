'use client';
import { useEffect, useState } from 'react';
import { request } from '@/lib/api/client';

/** Version and reachability of the server, which support will ask for first. */
export function InstallationStatus() {
  const [text, setText] = useState('Checking the server …');
  useEffect(() => {
    const controller = new AbortController();
    request('/health', { background: true, signal: controller.signal })
      .then((response) => response.json() as Promise<{ version: string }>)
      .then(({ version }) => setText(`The server answers and runs version ${version}.`))
      .catch(() => {
        if (!controller.signal.aborted) setText('The server does not answer at the moment. Mention this when you ask for help.');
      });
    return () => controller.abort();
  }, []);
  return <p aria-live="polite">{text}</p>;
}
