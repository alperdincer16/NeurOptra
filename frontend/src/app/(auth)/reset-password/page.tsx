import type { Metadata } from 'next';
import { ResetPassword } from '@/components/auth/token-forms';

export const metadata: Metadata = { title: 'Choose a new password' };

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ token?: string | string[] }> }) {
  const { token } = await searchParams;
  return <ResetPassword token={typeof token === 'string' && token ? token : undefined} />;
}
