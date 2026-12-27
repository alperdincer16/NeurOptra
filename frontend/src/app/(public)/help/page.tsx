import clsx from 'clsx';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ResearchNotice } from '@/components/brand';
import { helpGroups } from '@/components/help';
import { pageWidth } from '@/components/shell/page-width';

export const metadata: Metadata = { title: 'User guide', description: 'How to use NeurOptra, from the first upload to the exported plan.' };

export default function HelpPage() {
  return (
    <main id="content" className={clsx(pageWidth, 'py-10 lg:py-14')}>
      <h1 className="text-[28px] font-medium leading-tight tracking-[-0.02em] [font-stretch:90%] lg:text-[34px]">User guide</h1>
      <p className="mt-3 max-w-2xl text-base leading-relaxed text-dim">
        How to get from a scan to a surgical plan, and how to judge what you see on the way. If you are new, <Link href="/help/getting-started" className="text-accent underline underline-offset-2">start with a sample case</Link>.
      </p>
      <div className="mt-10 border-b border-line lg:mt-12">
        {helpGroups.map((group) => (
          <section key={group.title} aria-labelledby={`${group.topics[0].slug}-group`} className="grid gap-x-12 gap-y-4 border-t border-line py-7 lg:grid-cols-[15rem_minmax(0,1fr)]">
            <h2 id={`${group.topics[0].slug}-group`} className="text-base font-medium">{group.title}</h2>
            <ul className="grid gap-x-10 gap-y-5 sm:grid-cols-2">
              {group.topics.map((topic) => (
                <li key={topic.slug}>
                  <Link href={`/help/${topic.slug}`} className="text-base font-medium text-accent hover:underline">{topic.title}</Link>
                  <p className="text-dim">{topic.summary}</p>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
      <ResearchNotice className="mt-6 max-w-2xl" />
    </main>
  );
}
