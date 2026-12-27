'use client';
import { Mail } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { request } from '@/lib/api/client';
import type { OutboxEmail } from '@/lib/api/types';
import { formatRelative } from '@/lib/format';

/**
 * Development and test servers without a mail server keep their messages in an outbox. This panel
 * shows them where a person would otherwise wait for an email. In production the endpoint does not
 * exist and nothing is rendered.
 */
export function DevelopmentMail({ to }: { to?: string }) {
  const [mails, setMails] = useState<OutboxEmail[] | null>(null);

  useEffect(() => {
    let timer = 0;
    const leaving = new AbortController();
    const look = async () => {
      try {
        const response = await request('/dev/outbox', { background: true, signal: leaving.signal });
        const list = (await response.json()) as OutboxEmail[];
        if (leaving.signal.aborted) return;
        setMails(list);
        timer = window.setTimeout(look, 3000);
      } catch {
        // Not a development server, or not reachable: do not ask again.
      }
    };
    void look();
    return () => {
      leaving.abort();
      window.clearTimeout(timer);
    };
  }, []);

  if (!mails) return null;
  const shown = mails.filter((mail) => !to || mail.to.toLowerCase() === to.trim().toLowerCase()).slice(0, 4);
  return (
    <aside aria-label="Development mail" className="mt-8 border-t border-dashed border-line-strong pt-4 text-[13px]">
      <p className="flex items-center gap-2 text-dim">
        <Mail size={14} aria-hidden />
        <span><span className="font-medium text-text">Development mail.</span> This server has no mail server, so messages are listed here.</span>
      </p>
      {shown.length ? (
        <ul className="mt-2">
          {shown.map((mail) => (
            <li key={mail.id} className="flex items-baseline justify-between gap-4 border-t border-line py-2">
              <span className="min-w-0">
                <span className="block truncate font-medium">{mail.subject}</span>
                <span className="block truncate text-faint">{mail.to}, {formatRelative(mail.created_at)}</span>
              </span>
              {mail.link && <Link href={toPath(mail.link)} className="shrink-0 font-medium text-accent hover:underline">Open link</Link>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-faint">No message{to ? ` for ${to}` : ''} yet.</p>
      )}
    </aside>
  );
}

/** Links carry the public address, which on a development machine is often another port. */
function toPath(link: string): string {
  try {
    const url = new URL(link);
    return url.pathname + url.search;
  } catch {
    return link;
  }
}
