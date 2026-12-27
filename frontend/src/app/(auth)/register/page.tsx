import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { RegisterForm } from '@/components/auth/register-form';

export const metadata: Metadata = { title: 'Create account' };

/** Invitation emails link here with `?invite=`; the invitation has its own page. */
export default async function RegisterPage({ searchParams }: { searchParams: Promise<{ invite?: string | string[] }> }) {
  const { invite } = await searchParams;
  if (typeof invite === 'string' && invite) redirect(`/accept-invite?token=${encodeURIComponent(invite)}`);
  return <RegisterForm />;
}
