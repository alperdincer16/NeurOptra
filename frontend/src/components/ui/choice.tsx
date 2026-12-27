'use client';
import clsx from 'clsx';
import { Tabs as RadixTabs, ToggleGroup } from 'radix-ui';
import { useEffect, useRef, type ReactNode } from 'react';
import { Tooltip } from './tooltip';

export interface Choice<V extends string> { value: V; label: ReactNode; icon?: ReactNode; tooltip?: string; description?: string; disabled?: boolean }

/** One of a few, all visible. */
export function Segmented<V extends string>({ value, onChange, options, ariaLabel, size = 'md', className }: { value: V; onChange: (value: V) => void; options: Choice<V>[]; ariaLabel: string; size?: 'sm' | 'md'; className?: string }) {
  return (
    <ToggleGroup.Root type="single" value={value} onValueChange={(next) => next && onChange(next as V)} aria-label={ariaLabel} className={clsx('inline-flex rounded-md bg-sunken p-0.5', className)}>
      {options.map((option) => {
        // Styled by aria-checked: a tooltip around the item replaces its data-state.
        const item = (
          <ToggleGroup.Item
            key={option.value}
            value={option.value}
            disabled={option.disabled}
            aria-label={typeof option.label === 'string' ? option.label : option.tooltip}
            className={clsx(
              'inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm font-medium text-dim transition-colors hover:not-disabled:text-text aria-checked:bg-raised aria-checked:text-text disabled:opacity-40',
              'aria-checked:shadow-[0_0_0_1px_var(--line-strong)]',
              size === 'sm' ? 'h-6 px-2 text-xs' : 'h-8 px-3 text-[13px]',
            )}
          >
            {option.icon}
            {option.label}
          </ToggleGroup.Item>
        );
        return option.tooltip ? <Tooltip key={option.value} title={option.tooltip} description={option.description}>{item}</Tooltip> : item;
      })}
    </ToggleGroup.Root>
  );
}

export function Tabs<V extends string>({ value, onChange, tabs, children, className }: { value: V; onChange: (value: V) => void; tabs: { value: V; label: ReactNode; count?: number }[]; children: ReactNode; className?: string }) {
  const strip = useRef<HTMLDivElement>(null);
  // On a narrow screen the strip scrolls. The chosen tab must be in sight, also when an address leads to it.
  useEffect(() => {
    const list = strip.current;
    const active = list?.querySelector<HTMLElement>('[data-state=active]');
    if (!list || !active) return;
    const { offsetLeft: start, offsetWidth: width } = active;
    if (start < list.scrollLeft || start + width > list.scrollLeft + list.clientWidth) list.scrollLeft = start - (list.clientWidth - width) / 2;
  }, [value]);
  return (
    <RadixTabs.Root value={value} onValueChange={(next) => onChange(next as V)} className={className}>
      <RadixTabs.List ref={strip} className="relative flex gap-5 overflow-x-auto border-b border-line">
        {tabs.map((tab) => (
          <RadixTabs.Trigger key={tab.value} value={tab.value} className="-mb-px whitespace-nowrap border-b-2 border-transparent pb-2 pt-1 text-sm font-medium text-dim transition-colors hover:text-text data-[state=active]:border-accent data-[state=active]:text-text">
            {tab.label}
            {tab.count !== undefined && <>{' '}<span className="num ml-1 text-xs text-faint">{tab.count}</span></>}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {children}
    </RadixTabs.Root>
  );
}
export const TabPanel = ({ value, children, className }: { value: string; children: ReactNode; className?: string }) => (
  <RadixTabs.Content value={value} className={clsx('outline-none', className)}>{children}</RadixTabs.Content>
);
