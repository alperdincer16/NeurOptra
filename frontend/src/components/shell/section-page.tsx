'use client';
import clsx from 'clsx';
import type { ReactNode } from 'react';
import { useUrlState } from '@/lib/url-state';
import { pageWidth } from './page-width';

export interface PageSection {
  id: string;
  label: string;
  content: ReactNode;
  /** Uses the whole width, for tables */
  wide?: boolean;
}

/** A page made of sections with its own navigation: settings and administration. `?section=` selects one. */
export function SectionPage({ title, subtitle, sections }: { title: string; subtitle?: ReactNode; sections: PageSection[] }) {
  const url = useUrlState();
  const current = sections.find((section) => section.id === url.get('section')) ?? sections[0];
  return (
    <main id="content" className={clsx(pageWidth, 'pb-14 pt-6')}>
      <h1 className="text-[26px] font-medium leading-tight tracking-[-0.022em] [font-stretch:86%]">{title}</h1>
      {subtitle && <div className="mt-1 text-dim">{subtitle}</div>}
      <div className="mt-6 grid grid-cols-1 gap-x-12 gap-y-6 lg:grid-cols-[12rem_minmax(0,1fr)]">
        <nav aria-label={title} className="border-b border-line lg:border-b-0">
          <ul className="-mb-px flex gap-5 overflow-x-auto lg:sticky lg:top-18 lg:mb-0 lg:-ml-2 lg:flex-col lg:gap-0.5">
            {sections.map((section) => {
              const active = section.id === current.id;
              return (
                <li key={section.id}>
                  <a
                    href={`?section=${section.id}`}
                    aria-current={active ? 'page' : undefined}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                      event.preventDefault();
                      url.set({ section: section.id }, { push: true });
                      window.scrollTo(0, 0);
                    }}
                    className={clsx(
                      'block whitespace-nowrap border-b-2 pb-2 pt-1 text-sm font-medium transition-colors lg:rounded-md lg:border-b-0 lg:px-2 lg:py-1.5',
                      active ? 'border-accent text-text lg:bg-accent-soft lg:text-accent' : 'border-transparent text-dim hover:text-text lg:hover:bg-raised',
                    )}
                  >
                    {section.label}
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className={clsx('min-w-0', !current.wide && 'max-w-3xl')}>{current.content}</div>
      </div>
    </main>
  );
}

/** One subject of a settings page, with the explanation beside the controls on wide screens. */
export function SettingsBlock({ title, description, action, children, id }: { title: string; description?: ReactNode; action?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section id={id} aria-label={title} className="border-b border-line py-7 first:pt-0 last:border-b-0">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-[min(100%,18rem)] max-w-2xl flex-1">
          <h2 className="text-base font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-dim">{description}</p>}
        </div>
        {action}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}
