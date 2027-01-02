'use client';
import { useState, type CSSProperties } from 'react';
import { CORNER, HEIGHT, LEVEL, SliceStack } from './slice-stack';

const steps = [
  { name: 'Upload', text: 'Import patient MRI and CT imaging.' },
  { name: 'Reconstruct', text: 'Generate patient-specific anatomical models.' },
  { name: 'Edit', text: 'Refine and manipulate individual anatomical structures.' },
  { name: 'Plan', text: 'Design and simulate surgical approaches.' },
  { name: 'Export', text: 'Save, share, and export surgical plans.' },
];

/**
 * The five steps as five levels of the same head, joined by one straight path from entry to target.
 * Each step names the level at the height where its frame points to it.
 */
export function Workflow() {
  const [active, setActive] = useState<number | null>(null);
  return (
    // The path begins above the figure, by almost a quarter of its width. Where the text stands above it, that needs room.
    <div className="grid grid-cols-1 gap-y-8 pt-[23.2%] sm:grid-cols-[minmax(0,46%)_minmax(0,1fr)] sm:pt-[10.7%] xl:grid-cols-[560px_minmax(0,1fr)] xl:pt-0">
      <SliceStack active={active} annotated />
      <ol className="relative">
        {steps.map((step, index) => (
          <li
            key={step.name}
            className="group max-sm:border-t max-sm:border-line max-sm:py-4"
            style={{ '--y': `${((CORNER.y + index * LEVEL) / HEIGHT) * 100}%` } as CSSProperties}
            onPointerEnter={() => setActive(index)}
            onPointerLeave={() => setActive(null)}
          >
            <div className="flex items-baseline gap-3 sm:absolute sm:inset-x-0 sm:bottom-[calc(100%-var(--y)-0.5px)] sm:border-b sm:border-line-strong sm:pb-1.5 sm:pl-1 sm:transition-colors sm:group-hover:border-accent">
              <span className="w-7 text-[26px] font-light leading-none text-dim [font-stretch:80%] sm:text-[34px]">{index + 1}</span>
              <h3 className="text-lg font-medium leading-none sm:text-xl">{step.name}</h3>
            </div>
            <p className="mt-1.5 max-w-xs pl-10 text-dim sm:absolute sm:left-1 sm:top-[var(--y)] sm:mt-2.5 sm:text-[15px]">{step.text}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
