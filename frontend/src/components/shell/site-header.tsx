'use client';
import clsx from 'clsx';
import { Menu as MenuIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { Logo } from '@/components/brand';
import { buttonClass, IconButton, Menu } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { AccountMenu } from './account-menu';
import { pageWidth } from './page-width';
import { ThemeSwitch } from './theme-switch';
import { UploadIndicator } from './upload-indicator';

interface NavItem { href: string; label: string }

const visitorNav: NavItem[] = [
  { href: '/#workflow', label: 'Workflow' },
  { href: '/#capabilities', label: 'Capabilities' },
  { href: '/#responsibility', label: 'Research use' },
  { href: '/help', label: 'Help' },
];

/** The same header everywhere outside the workstation. What it offers depends on who is looking. */
export function SiteHeader() {
  const auth = useAuth((s) => s.auth);
  const loading = useAuth((s) => s.loading);
  const pathname = usePathname();
  const router = useRouter();
  const user = auth?.status === 'authenticated' ? auth.user : null;

  const nav: NavItem[] = user
    ? [
        { href: '/cases', label: 'Cases' },
        ...(user.role === 'admin' ? [{ href: '/admin', label: 'Administration' }] : []),
        { href: '/help', label: 'Help' },
      ]
    : visitorNav;
  const isCurrent = (href: string) => !href.includes('#') && (pathname === href || pathname.startsWith(`${href}/`));

  return (
    <header className="sticky top-0 z-40 border-b border-line bg-surface">
      <div className={clsx(pageWidth, 'flex h-13 items-center gap-3')}>
        <Link href={user ? '/cases' : '/'} aria-label={user ? 'NeurOptra, all cases' : 'NeurOptra, start page'} className="mr-3 flex rounded-sm">
          <Logo size={22} />
        </Link>
        <nav aria-label="Main" className="hidden h-full items-stretch gap-1 md:flex">
          {nav.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              aria-current={isCurrent(item.href) ? 'page' : undefined}
              className="-mb-px flex items-center border-b-2 border-transparent px-2.5 text-sm font-medium text-dim transition-colors hover:text-text aria-[current=page]:border-accent aria-[current=page]:text-text"
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          {user && <UploadIndicator />}
          <ThemeSwitch />
          {user ? (
            <AccountMenu user={user} />
          ) : (
            <div className={clsx('hidden items-center gap-1.5 sm:flex', loading && 'invisible')}>
              <Link href="/login" className={buttonClass('ghost')}>Sign in</Link>
              <Link href="/register" className={buttonClass('primary')}>Create account</Link>
            </div>
          )}
          <span className="md:hidden">
            <Menu
              align="end"
              trigger={<IconButton label="Menu"><MenuIcon size={18} aria-hidden /></IconButton>}
              items={[
                ...nav.map((item) => ({ label: item.label, onSelect: () => router.push(item.href) })),
                ...(user ? [] : [
                  { kind: 'separator' as const },
                  { label: 'Sign in', onSelect: () => router.push('/login') },
                  { label: 'Create account', onSelect: () => router.push('/register') },
                ]),
              ]}
            />
          </span>
        </div>
      </div>
    </header>
  );
}

export function SkipLink() {
  return (
    <a href="#content" className="absolute left-2 top-2 z-50 -translate-y-16 rounded-md bg-accent px-3 py-2 text-sm font-medium text-accent-ink focus:translate-y-0">
      Skip to content
    </a>
  );
}
