'use client';
import Link from 'next/link';
import { useAuth } from '@/lib/auth';

export interface FooterGroup { title: string; links: { href: string; label: string }[] }

export function FooterLinks({ title, links }: FooterGroup) {
  return (
    <nav aria-label={title}>
      <p className="text-sm font-medium">{title}</p>
      <ul className="mt-2 space-y-1.5">
        {links.map((link) => (
          <li key={link.href}><Link href={link.href} className="text-dim hover:text-text hover:underline">{link.label}</Link></li>
        ))}
      </ul>
    </nav>
  );
}

const visitor: FooterGroup['links'] = [
  { href: '/login', label: 'Sign in' },
  { href: '/register', label: 'Create account' },
  { href: '/forgot-password', label: 'Reset password' },
];
const member: FooterGroup['links'] = [
  { href: '/cases', label: 'Cases' },
  { href: '/settings', label: 'Settings' },
];

/** Nobody who is signed in is asked to sign in. */
export function AccountLinks() {
  const signedIn = useAuth((s) => s.auth?.status === 'authenticated');
  return <FooterLinks title="Account" links={signedIn ? member : visitor} />;
}
