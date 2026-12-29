import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo, ResearchNotice } from '@/components/brand';
import { SliceStack } from '@/components/landing/slice-stack';
import { SkipLink } from '@/components/shell/site-header';
import { ThemeSwitch } from '@/components/shell/theme-switch';

export const metadata: Metadata = { robots: { index: false } };

/** Account pages: the form on the left, a quiet figure on the right where there is room for it. */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 min-h-dvh lg:grid-cols-[minmax(30rem,46%)_minmax(0,1fr)]">
      <SkipLink />
      <div className="flex flex-col px-5 sm:px-10 lg:px-14">
        <header className="flex h-16 items-center justify-between">
          <Link href="/" aria-label="NeurOptra, start page" className="flex rounded-sm"><Logo size={24} /></Link>
          <ThemeSwitch />
        </header>
        <main id="content" className="mx-auto w-full max-w-[25rem] flex-1 py-10 lg:mx-0 lg:pt-[max(2.5rem,12dvh)]">{children}</main>
        <footer className="border-t border-line py-4">
          <ResearchNotice />
          <p className="mt-1 flex gap-4 text-[13px]">
            <Link href="/privacy" className="text-dim hover:text-text hover:underline">Privacy</Link>
            <Link href="/terms" className="text-dim hover:text-text hover:underline">Terms of use</Link>
            <Link href="/contact" className="text-dim hover:text-text hover:underline">Contact and support</Link>
          </p>
        </footer>
      </div>
      <div className="sticky top-0 hidden h-dvh items-center justify-center overflow-hidden border-l border-line bg-surface lg:flex">
        <SliceStack className="h-[92%] max-h-[58rem]" />
      </div>
    </div>
  );
}
