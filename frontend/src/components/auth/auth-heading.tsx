import type { ReactNode } from 'react';

export function AuthHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="mb-6">
      <h1 className="text-[28px] font-medium leading-tight tracking-[-0.02em] [font-stretch:90%]">{title}</h1>
      {children && <div className="mt-2 text-dim">{children}</div>}
    </div>
  );
}

export const authLink = 'font-medium text-accent hover:underline';
