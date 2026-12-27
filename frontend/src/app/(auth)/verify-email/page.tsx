import type { Metadata } from 'next';
import { VerifyEmail } from '@/components/auth/token-forms';

export const metadata: Metadata = { title: 'Confirm email address' };

export default async function VerifyEmailPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  return <VerifyEmail token={typeof token === 'string' && token ? token : undefined} />;
}
