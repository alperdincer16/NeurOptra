import clsx from 'clsx';
import Link from 'next/link';
import { Logo, ResearchNotice } from '@/components/brand';
import { pageWidth } from './page-width';

const groups: { title: string; links: { href: string; label: string }[] }[] = [
  {
    title: 'Product',
    links: [
      { href: '/#workflow', label: 'Workflow' },
      { href: '/#capabilities', label: 'Capabilities' },
      { href: '/help', label: 'User guide' },
      { href: '/help/limitations', label: 'Known limitations' },
    ],
  },
  {
    title: 'Account',
    links: [
      { href: '/login', label: 'Sign in' },
      { href: '/register', label: 'Create account' },
      { href: '/forgot-password', label: 'Reset password' },
    ],
  },
  {
    title: 'Legal and support',
    links: [
      { href: '/privacy', label: 'Privacy' },
      { href: '/terms', label: 'Terms of use' },
      { href: '/contact', label: 'Contact and support' },
    ],
  },
];

/** Public pages. */
export function SiteFooter() {
  return (
    <footer className="border-t border-line bg-surface">
      <div className={clsx(pageWidth, 'grid gap-x-10 gap-y-8 py-10 md:grid-cols-[minmax(0,1.6fr)_repeat(3,minmax(0,1fr))]')}>
        <div>
          <Logo size={24} />
          <p className="mt-2 text-dim">From scan to surgical strategy.</p>
          <ResearchNotice className="mt-4 max-w-md" />
        </div>
        {groups.map((group) => (
          <nav key={group.title} aria-label={group.title}>
            <p className="text-sm font-medium">{group.title}</p>
            <ul className="mt-2 space-y-1.5">
              {group.links.map((link) => (
                <li key={link.href}><Link href={link.href} className="text-dim hover:text-text hover:underline">{link.label}</Link></li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
    </footer>
  );
}

/** Signed-in pages: the notice that belongs next to patient data, and little else. */
export function AppFooter() {
  return (
    <footer className="border-t border-line">
      <div className={clsx(pageWidth, 'flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2 py-4')}>
        <ResearchNotice />
        <ul className="flex flex-wrap gap-x-5 text-[13px]">
          {[['/help', 'Help'], ['/privacy', 'Privacy'], ['/terms', 'Terms of use'], ['/contact', 'Contact and support']].map(([href, label]) => (
            <li key={href}><Link href={href} className="text-dim hover:text-text hover:underline">{label}</Link></li>
          ))}
        </ul>
      </div>
    </footer>
  );
}
