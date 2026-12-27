import type { Metadata } from 'next';
import { AcceptInvite } from '@/components/auth/token-forms';

export const metadata: Metadata = { title: 'Accept invitation' };

export default async function AcceptInvitePage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  return <AcceptInvite token={typeof token === 'string' && token ? token : undefined} />;
}
