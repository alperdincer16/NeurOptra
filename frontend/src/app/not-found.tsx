import type { Metadata } from 'next';
import Link from 'next/link';
import { StatusPage } from '@/components/shell/status-page';
import { buttonClass } from '@/components/ui';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <StatusPage
      title="There is no page at this address"
      actions={
        <>
          <Link href="/cases" className={buttonClass('primary')}>Go to your cases</Link>
          <Link href="/help" className={buttonClass('secondary')}>Open the user guide</Link>
        </>
      }
    >
      <p>The link may be incomplete, or the page was moved.</p>
    </StatusPage>
  );
}
