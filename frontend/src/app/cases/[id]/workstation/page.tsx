import type { Metadata } from 'next';
import { RequireAuth } from '@/components/shell/require-auth';
import { WorkstationLoader } from '@/workstation/loader';

export const metadata: Metadata = { title: 'Workstation', robots: { index: false, follow: false } };

export default async function WorkstationPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<'plan' | 'comment', string | string[] | undefined>> }) {
  const [{ id }, { plan, comment }] = await Promise.all([params, searchParams]);
  return (
    <RequireAuth>
      <WorkstationLoader caseId={id} planId={typeof plan === 'string' ? plan : null} commentId={typeof comment === 'string' ? comment : null} />
    </RequireAuth>
  );
}
