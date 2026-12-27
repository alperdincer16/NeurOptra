'use client';
import Link from 'next/link';
import { useEffect } from 'react';
import { StatusPage } from '@/components/shell/status-page';
import { Button, buttonClass } from '@/components/ui';

export default function ErrorPage({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  const digest = typeof error === 'object' && error !== null && 'digest' in error ? String(error.digest) : null;
  return (
    <StatusPage
      title="This page stopped working"
      actions={
        <>
          <Button variant="primary" onClick={retry}>Try again</Button>
          <Link href="/cases" className={buttonClass('secondary')}>Go to your cases</Link>
        </>
      }
    >
      <p>An error in NeurOptra interrupted it. What was saved before is not affected; text you had not saved is lost.</p>
      <p className="mt-2">If it happens again, tell your support what you did just before{digest ? <> and give them this number: <span className="num text-sm text-text">{digest}</span></> : null}.</p>
    </StatusPage>
  );
}
