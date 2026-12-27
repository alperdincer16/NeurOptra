import type { Metadata } from 'next';
import { LinkButton } from '@/components/shell/link-button';
import { StatusPage } from '@/components/shell/status-page';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <StatusPage
      title="There is no page at this address"
      actions={
        <>
          <LinkButton href="/cases" variant="primary">Go to your cases</LinkButton>
          <LinkButton href="/help">Open the user guide</LinkButton>
        </>
      }
    >
      <p>The link may be incomplete, or the page was moved.</p>
    </StatusPage>
  );
}
