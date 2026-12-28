import clsx from 'clsx';
import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import { helpGroups } from '.';
import type { HelpTopic } from './parts';

function Topics({ current }: { current?: HelpTopic }) {
  return (
    <div className="space-y-5">
      {helpGroups.map((group) => (
        <div key={group.title}>
          <p className="text-[13px] text-faint">{group.title}</p>
          <ul className="mt-1.5 border-l border-line">
            {group.topics.map((topic) => {
              const here = topic.slug === current?.slug;
              return (
                <li key={topic.slug}>
                  <Link
                    href={`/help/${topic.slug}`}
                    aria-current={here ? 'page' : undefined}
                    className={clsx('-ml-px block border-l py-1 pl-3', here ? 'border-accent font-medium text-text' : 'border-transparent text-dim hover:border-line-strong hover:text-text')}
                  >
                    {topic.title}
                  </Link>
                  {here && (
                    <ul className="mb-1.5">
                      {topic.sections.map((section) => <li key={section.id}><a href={`#${section.id}`} className="block py-0.5 pl-6 text-[13px] text-dim hover:text-text">{section.title}</a></li>)}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Topics of the guide with the sections of the current one. Folded away on small screens. */
export function HelpNav({ current }: { current?: HelpTopic }) {
  return (
    <>
      <details className="group border-y border-line lg:hidden">
        <summary className="flex cursor-pointer list-none items-center justify-between py-2.5 font-medium [&::-webkit-details-marker]:hidden">
          User guide<ChevronDown size={16} aria-hidden className="text-faint transition-transform group-open:rotate-180" />
        </summary>
        <nav aria-label="User guide" className="pb-4"><Topics current={current} /></nav>
      </details>
      <nav aria-label="User guide" className="scroll-slim hidden max-h-[calc(100dvh-7rem)] overflow-y-auto lg:block"><Topics current={current} /></nav>
    </>
  );
}
