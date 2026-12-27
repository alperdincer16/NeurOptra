import type { ReactNode } from 'react';

/**
 * The buttons of a form in a dialog. They look like the footer of `Dialog` and stay visible while
 * a long form scrolls, but are part of the form that they submit.
 */
export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="sticky -bottom-3 -mx-5 -mb-3 mt-5 flex rounded-b-xl flex-wrap justify-end gap-2 border-t border-line bg-surface px-5 py-3">{children}</div>;
}
