'use client';
import clsx from 'clsx';
import { useEffect, useRef, useState, type ReactNode } from 'react';

/** A wide table in a narrow window scrolls inside this box, not with the page. While it does, the arrow keys can scroll it as well. */
export function ScrollBox({ label, className, children }: { /** What the box contains, for screen readers */ label: string; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setScrolls(element.scrollWidth > element.clientWidth));
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);

  // Positioned, because labels for screen readers would otherwise stick out of the box.
  return (
    <div ref={box} {...(scrolls ? { role: 'group', 'aria-label': label, tabIndex: 0 } : {})} className={clsx('relative overflow-x-auto border-y border-line', className)}>
      {children}
    </div>
  );
}
