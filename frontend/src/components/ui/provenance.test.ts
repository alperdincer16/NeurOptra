import { createElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { KindBadge, MethodBadge } from './provenance';

// What a badge says when somebody points at it is drawn only then.
vi.mock('./tooltip', () => ({ Tooltip: ({ title, description, children }: { title: string; description: string; children: ReactNode }) => [children, ` (${title}: ${description})`] }));
const textOf = (badge: ReactElement) => renderToStaticMarkup(badge).replace(/<[^>]*>/g, '');
const read = (props: Parameters<typeof MethodBadge>[0]) => textOf(createElement(MethodBadge, props));

describe('the badge of a mask that a person changed', () => {
  it('does not claim that an algorithm made it: it can have come from a file', () => {
    expect(read({ method: 'edited' })).toBe('Edited (Edited: Produced by an algorithm or loaded from a file, then changed by a person.)');
  });

  it('says that it is about the mask beside the badge of a surface', () => {
    expect(read({ method: 'edited', onSurface: true })).toMatch(/^Mask edited \(Mask edited: /);
    expect(read({ method: 'estimated', onSurface: true })).toMatch(/^Estimated \(Estimated: /);
  });
});

describe('the badge of a surface that is not the original', () => {
  it('fits one that was corrected, one that was built again and one from a file', () => {
    expect(textOf(createElement(KindBadge, { kind: 'edited', origin: 'imported' })))
      .toBe('Edited (Edited: A person changed this surface or had it built again from the segmentation. The original is kept.)');
  });
});
