'use client';
import clsx from 'clsx';
import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { Spinner } from './feedback';
import { Tooltip } from './tooltip';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  icon?: ReactNode;
  ref?: Ref<HTMLButtonElement>;
}

export const buttonClass = (variant: ButtonProps['variant'] = 'secondary', size: ButtonProps['size'] = 'md', className?: string): string =>
  clsx(
    'inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium transition-colors duration-100',
    'disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:pointer-events-none aria-disabled:opacity-45',
    size === 'sm' && 'h-7 px-2.5 text-[13px]',
    size === 'md' && 'h-9 px-3.5 text-sm',
    size === 'lg' && 'h-11 px-5 text-[15px]',
    variant === 'primary' && 'bg-accent text-accent-ink hover:not-disabled:bg-accent-hover',
    variant === 'secondary' && 'border border-line-strong bg-surface text-text hover:not-disabled:bg-raised',
    variant === 'ghost' && 'text-dim hover:not-disabled:bg-raised hover:not-disabled:text-text',
    variant === 'danger' && 'border border-danger text-danger hover:not-disabled:bg-danger-soft',
    className,
  );

export function Button({ variant, size, loading, icon, className, children, disabled, type = 'button', ...rest }: ButtonProps) {
  return (
    <button type={type} className={buttonClass(variant, size, className)} disabled={disabled || loading} aria-busy={loading || undefined} {...rest}>
      {loading ? <Spinner size={14} /> : icon}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Accessible name, also shown as the tooltip title */
  label: string;
  /** One sentence on what the tool does */
  description?: ReactNode;
  shortcut?: string;
  active?: boolean;
  size?: 'sm' | 'md';
  tooltipSide?: 'top' | 'right' | 'bottom' | 'left';
  ref?: Ref<HTMLButtonElement>;
}

export function IconButton({ label, description, shortcut, active, size = 'md', tooltipSide, className, children, type = 'button', ...rest }: IconButtonProps) {
  return (
    <Tooltip title={label} description={description} shortcut={shortcut} side={tooltipSide}>
      <button
        type={type}
        aria-label={label}
        aria-pressed={active}
        className={clsx(
          'inline-flex shrink-0 items-center justify-center rounded-md transition-colors duration-100 disabled:cursor-not-allowed disabled:opacity-40',
          size === 'sm' ? 'size-6' : 'size-8',
          active ? 'bg-accent-soft text-accent' : 'text-dim hover:not-disabled:bg-raised hover:not-disabled:text-text',
          className,
        )}
        {...rest}
      >
        {children}
      </button>
    </Tooltip>
  );
}
