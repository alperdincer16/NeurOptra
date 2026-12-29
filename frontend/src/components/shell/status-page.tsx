import Link from 'next/link';
import type { ReactNode } from 'react';
import { Logo } from '@/components/brand';

/** 404 and errors: a page of its own, without the header, which may be what failed. */
export function StatusPage({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col px-5 sm:px-10">
      <header className="flex h-16 items-center"><Link href="/" aria-label="NeurOptra, start page" className="flex rounded-sm"><Logo size={24} /></Link></header>
      <main id="content" className="flex flex-1 flex-col justify-center pb-[18dvh]">
        <h1 className="max-w-xl text-[clamp(2rem,5vw,3rem)] font-medium leading-[1.05] tracking-[-0.022em] [font-stretch:86%]">{title}</h1>
        <div className="mt-4 max-w-lg text-base text-dim">{children}</div>
        <div className="mt-7 flex flex-wrap gap-3">{actions}</div>
      </main>
    </div>
  );
}
