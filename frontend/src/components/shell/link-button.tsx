'use client';
import Link from 'next/link';
import type { ComponentProps } from 'react';
import { buttonClass } from '@/components/ui';

/** A link that looks like a button, usable from server components. */
export function LinkButton({ variant = 'secondary', size = 'md', className, ...link }: ComponentProps<typeof Link> & { variant?: Parameters<typeof buttonClass>[0]; size?: Parameters<typeof buttonClass>[1] }) {
  return <Link {...link} className={buttonClass(variant, size, className)} />;
}
