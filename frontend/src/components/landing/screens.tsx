'use client';
import { Tabs } from 'radix-ui';

export interface Screen { name: string; title: string; text: string; alt: string }

/** One large screenshot at a time, because the interface is too dense to be read in a thumbnail. */
export function Screens({ screens }: { screens: Screen[] }) {
  return (
    <Tabs.Root defaultValue={screens[0].name} orientation="vertical" className="grid grid-cols-1 gap-6 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-10">
      <Tabs.List aria-label="Screenshots" className="scroll-slim flex gap-x-6 overflow-x-auto border-b border-line lg:flex-col lg:gap-0 lg:overflow-visible lg:border-b-0">
        {screens.map((screen) => (
          <Tabs.Trigger
            key={screen.name}
            value={screen.name}
            className="group -mb-px shrink-0 border-b-2 border-transparent pb-2 text-left transition-colors data-[state=active]:border-accent lg:mb-0 lg:border-b-0 lg:border-l-2 lg:border-line lg:py-3 lg:pl-4"
          >
            <span className="block font-medium text-dim group-hover:text-text group-data-[state=active]:text-text">{screen.title}</span>
            <span className="mt-0.5 hidden text-[13px] text-faint group-data-[state=active]:text-dim lg:block">{screen.text}</span>
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {screens.map((screen) => (
        <Tabs.Content key={screen.name} value={screen.name} tabIndex={-1} className="min-w-0 outline-none">
          <figure>
            <img src={`/screens/${screen.name}.webp`} width={1600} height={1000} alt={screen.alt} loading="lazy" decoding="async" className="h-auto w-full rounded-lg border border-line-strong" />
            <figcaption className="mt-3 text-dim lg:hidden">{screen.text}</figcaption>
          </figure>
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
}
