/** Panels without a browser: what they say about the state the stores have now. */
import React, { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { vi } from 'vitest';
import { TooltipProvider } from '@/components/ui';

/** The markup of a panel. Rendering on a server would read the state that every store started with. */
export function markupOf(panel: ReactElement): string {
  const reading = vi.spyOn(React, 'useSyncExternalStore').mockImplementation((_, now) => now());
  try {
    return renderToStaticMarkup(createElement(TooltipProvider, null, panel));
  } finally {
    reading.mockRestore();
  }
}

/** The words in a piece of markup, a space between those of different elements */
export const wordsOf = (markup: string): string =>
  markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
