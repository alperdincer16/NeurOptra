import clsx from 'clsx';
import type { ReactNode } from 'react';
import { pageWidth } from './page-width';

/** Typography of running text. */
export const prose = clsx(
  'text-[15px] leading-relaxed text-dim',
  '[&_p]:mt-3 [&_ul]:mt-3 [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5 [&_ol]:mt-3 [&_ol]:list-decimal [&_ol]:space-y-1.5 [&_ol]:pl-5 [&_li]:pl-1',
  '[&_strong]:font-medium [&_strong]:text-text [&_a]:text-accent [&_a]:underline [&_a]:decoration-accent/40 [&_a]:underline-offset-2 [&_a:hover]:decoration-accent',
  '[&_h3]:mt-7 [&_h3]:text-base [&_h3]:font-medium [&_h3]:text-text [&_code]:font-mono [&_code]:text-[13px] [&_code]:text-text',
);

export interface ArticleSection { id: string; title: string; body: ReactNode }

/** A page of text: contents on the left, a readable column beside it. */
export function Article({ title, intro, sections, nav, footer }: { title: string; intro?: ReactNode; sections: ArticleSection[]; nav?: ReactNode; footer?: ReactNode }) {
  return (
    <div className={clsx(pageWidth, 'grid gap-x-12 gap-y-8 py-10 lg:grid-cols-[15rem_minmax(0,1fr)] lg:py-14')}>
      <aside className={clsx('lg:sticky lg:top-24 lg:self-start', !nav && 'hidden lg:block')}>
        {nav ?? (
          <nav aria-label="On this page">
            <p className="text-[13px] text-faint">On this page</p>
            <ul className="mt-2 border-l border-line">
              {sections.map((section) => (
                <li key={section.id}><a href={`#${section.id}`} className="-ml-px block border-l border-transparent py-1 pl-3 text-dim hover:border-accent hover:text-text">{section.title}</a></li>
              ))}
            </ul>
          </nav>
        )}
      </aside>
      <main id="content" className="min-w-0 max-w-[44rem]">
        <h1 className="text-[28px] font-medium leading-tight tracking-[-0.02em] [font-stretch:90%] lg:text-[34px]">{title}</h1>
        {intro && <div className="mt-3 text-base leading-relaxed text-dim [&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2">{intro}</div>}
        {sections.map((section) => (
          <section key={section.id} id={section.id} aria-labelledby={`${section.id}-title`} className="mt-10 scroll-mt-20">
            <h2 id={`${section.id}-title`} className="text-xl font-medium tracking-[-0.01em]">{section.title}</h2>
            <div className={prose}>{section.body}</div>
          </section>
        ))}
        {footer}
      </main>
    </div>
  );
}

/** Text that only the operating institution can supply. Clearly visible until somebody replaces it. */
export const FillIn = ({ children }: { children: ReactNode }) => (
  <mark className="rounded-sm bg-warn-soft px-1 py-0.5 text-warn [box-decoration-break:clone]">[{children}]</mark>
);

export const FillInNotice = () => (
  <div className="mt-6 border-l-2 border-warn pl-4 text-[15px] text-dim">
    NeurOptra is run by the institution that installed it, not by its developers. Passages marked <FillIn>like this</FillIn> must be completed by that institution before the page is valid.
  </div>
);
