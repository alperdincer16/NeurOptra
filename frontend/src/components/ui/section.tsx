'use client';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { create } from 'zustand';

/** Sections that were opened or closed by hand; the others follow `defaultOpen`. */
const useSections = create<Record<string, boolean>>(() => ({}));
/** Opens a section because something in it needs attention. */
export const revealSection = (id: string): void => useSections.setState({ [id]: true });

/** Collapsible group for dense side panels. Remembers its state for the page's lifetime. */
export function Section({ title, children, defaultOpen = true, actions, id }: { title: string; children: ReactNode; defaultOpen?: boolean; actions?: ReactNode; id?: string }) {
  const key = id ?? title;
  const open = useSections((s) => s[key] ?? defaultOpen);
  const bodyId = useId();
  return (
    <section className="border-b border-line">
      <div className="flex h-9 items-center gap-1 pl-1.5 pr-2">
        <h2 className="h-full min-w-0 flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            className="flex size-full items-center gap-1 text-left text-[13px] font-semibold text-text"
            onClick={() => useSections.setState({ [key]: !open })}
          >
            <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-faint transition-transform duration-100', open && 'rotate-90')} />
            <span className="truncate">{title}</span>
          </button>
        </h2>
        {actions}
      </div>
      {open && <div id={bodyId} className="px-3 pb-3">{children}</div>}
    </section>
  );
}

/** Label and value on one line, e.g. "Volume  12.4 mL". */
export function Datum({ label, children, title }: { label: ReactNode; children: ReactNode; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-[3px] text-[13px]" title={title}>
      <span className="text-dim">{label}</span>
      <span className="num text-right text-xs text-text">{children}</span>
    </div>
  );
}
