'use client';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { Button, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import { useSubmit } from '@/lib/use-submit';
import { AuthHeading, authLink } from './auth-heading';
import { DevelopmentMail } from './development-mail';

/** What to do while waiting for the confirmation link. */
export function CheckYourEmail({ email, title, children, onChangeAddress }: { email: string; title: string; children: ReactNode; onChangeAddress: () => void }) {
  const [again, setAgain] = useState(false);
  const { pending, message, submit } = useSubmit();
  return (
    <>
      <AuthHeading title={title}>{children}</AuthHeading>
      <p className="text-dim">Nothing there after a few minutes? Look in the spam folder, or have the link sent again.</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          loading={pending}
          disabled={again}
          onClick={() => void submit(async () => {
            const result = await api.auth.resendVerification(email);
            toast.success('Link requested', { description: result.message });
            setAgain(true);
          })}
        >
          {again ? 'Link sent again' : 'Send the link again'}
        </Button>
        <Button variant="ghost" onClick={onChangeAddress}>Use another address</Button>
      </div>
      {message && <p role="alert" className="mt-2 text-[13px] text-danger">{message}</p>}
      <p className="mt-6 text-sm text-dim">Already confirmed? <Link href="/login" className={authLink}>Sign in</Link></p>
      <DevelopmentMail to={email} />
    </>
  );
}
