'use client';
import { Tooltip as Radix } from 'radix-ui';
import type { ReactElement, ReactNode } from 'react';
import { Kbd } from './feedback';

export const TooltipProvider = ({ children }: { children: ReactNode }) => (
  <Radix.Provider delayDuration={450} skipDelayDuration={200}>
    {children}
  </Radix.Provider>
);

export function Tooltip({
  title,
  description,
  shortcut,
  side = 'bottom',
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  shortcut?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  children: ReactElement;
}) {
  return (
    <Radix.Root>
      <Radix.Trigger asChild>{children}</Radix.Trigger>
      <Radix.Portal>
        <Radix.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="z-[80] max-w-64 rounded-lg border border-line-strong bg-raised px-2.5 py-2 text-[13px] leading-snug text-text shadow-popover"
        >
          <span className="flex items-center justify-between gap-3">
            <span className="font-medium">{title}</span>
            {shortcut && <Kbd>{shortcut}</Kbd>}
          </span>
          {description && <span className="mt-1 block text-dim">{description}</span>}
        </Radix.Content>
      </Radix.Portal>
    </Radix.Root>
  );
}
