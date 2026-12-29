'use client';
import { Activity, useState, type ReactNode } from 'react';

/**
 * Something that keeps what was typed, chosen and opened in it while it is put away. It is built
 * when it is shown for the first time. While it is hidden, nothing in it can be reached or runs.
 */
export function Kept({ open, children }: { open: boolean; children: ReactNode }) {
  const [built, setBuilt] = useState(open);
  if (open && !built) setBuilt(true);
  return (open || built) && <Activity mode={open ? 'visible' : 'hidden'}>{children}</Activity>;
}
