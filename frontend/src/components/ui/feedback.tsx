'use client';
import clsx from 'clsx';
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import { create } from 'zustand';

export function Spinner({ size = 16, className, label }: { size?: number; className?: string; label?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" className={clsx('animate-[np-spin_0.8s_linear_infinite]', className)} role={label ? 'status' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <path d="M14.5 8A6.5 6.5 0 0 0 8 1.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

export const Kbd = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded-sm border border-line-strong bg-surface px-1.5 font-mono text-[11px] leading-[18px] text-dim">{children}</kbd>
);

export type Tone = 'neutral' | 'accent' | 'ok' | 'warn' | 'danger' | 'sim' | 'auto';
const toneClass: Record<Tone, string> = {
  neutral: 'bg-raised text-dim',
  accent: 'bg-accent-soft text-accent',
  ok: 'bg-ok-soft text-ok',
  warn: 'bg-warn-soft text-warn',
  danger: 'bg-danger-soft text-danger',
  sim: 'bg-sim-soft text-sim',
  auto: 'bg-auto-soft text-auto',
};

export function Badge({ tone = 'neutral', icon, children, className }: { tone?: Tone; icon?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <span className={clsx('inline-flex items-center gap-1 whitespace-nowrap rounded-sm px-1.5 py-px text-xs font-medium leading-[18px]', toneClass[tone], className)}>
      {icon}
      {children}
    </span>
  );
}

export function Progress({ value, label, tone = 'accent' }: { value: number; label?: string; tone?: 'accent' | 'warn' | 'danger' }) {
  const percent = Math.round(Math.min(Math.max(value, 0), 1) * 100);
  return (
    <div role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={label} className="h-1.5 w-full overflow-hidden rounded-full bg-line">
      <div
        className={clsx('h-full rounded-full transition-[width] duration-300', tone === 'accent' && 'bg-accent', tone === 'warn' && 'bg-warn', tone === 'danger' && 'bg-danger')}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

const bannerIcon = { info: Info, ok: CheckCircle2, warn: AlertTriangle, danger: XCircle };
export function Banner({ tone = 'info', title, children, action, className }: { tone?: 'info' | 'ok' | 'warn' | 'danger'; title?: ReactNode; children?: ReactNode; action?: ReactNode; className?: string }) {
  const Icon = bannerIcon[tone];
  return (
    <div
      role={tone === 'danger' ? 'alert' : undefined}
      className={clsx(
        'flex items-start gap-2.5 rounded-lg px-3 py-2.5 text-sm',
        tone === 'info' && 'bg-accent-soft',
        tone === 'ok' && 'bg-ok-soft',
        tone === 'warn' && 'bg-warn-soft',
        tone === 'danger' && 'bg-danger-soft',
        className,
      )}
    >
      <Icon
        size={16}
        aria-hidden
        className={clsx('mt-0.5 shrink-0', tone === 'info' && 'text-accent', tone === 'ok' && 'text-ok', tone === 'warn' && 'text-warn', tone === 'danger' && 'text-danger')}
      />
      <div className="min-w-0 flex-1">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={clsx(title && 'text-dim')}>{children}</div>}
      </div>
      {action}
    </div>
  );
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-12 text-center">
      {icon && <div className="mb-3 text-faint">{icon}</div>}
      <p className="font-medium">{title}</p>
      {children && <div className="mt-1 max-w-md text-dim">{children}</div>}
      {action && <div className="mt-4 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- toasts

interface ToastItem {
  id: number;
  tone: 'info' | 'ok' | 'warn' | 'danger';
  title: string;
  description?: string;
  action?: { label: string; run: () => void };
  /** 0 when it stays until it is dismissed */
  durationMs: number;
}
export const useToasts = create<{ items: ToastItem[] }>(() => ({ items: [] }));
let toastId = 0;
const clocks = new Map<number, ReturnType<typeof setTimeout>>();
/** Keeps a message while somebody points at it or has the focus in it: it may hold a button. */
export function holdToast(id: number) {
  clearTimeout(clocks.get(id));
  clocks.delete(id);
}
/** Lets a message go after its time, counted from now. */
export function releaseToast(id: number) {
  const item = useToasts.getState().items.find((each) => each.id === id);
  holdToast(id);
  if (item?.durationMs) clocks.set(id, setTimeout(() => dismiss(id), item.durationMs));
}
function dismiss(id: number) {
  holdToast(id);
  useToasts.setState((s) => ({ items: s.items.filter((item) => item.id !== id) }));
}

interface ToastOptions {
  description?: string;
  action?: ToastItem['action'];
  durationMs?: number;
  /** Takes the message away as soon as it no longer holds, e.g. the offer to stop something that is over */
  signal?: AbortSignal;
}
function show(tone: ToastItem['tone'], title: string, options: ToastOptions = {}) {
  if (options.signal?.aborted) return;
  const id = ++toastId;
  // Errors stay until dismissed: they usually need to be read twice.
  const durationMs = options.durationMs ?? (tone === 'danger' ? 0 : 5000);
  useToasts.setState((s) => ({ items: [...s.items.slice(-3), { id, tone, title, description: options.description, action: options.action, durationMs }] }));
  releaseToast(id);
  options.signal?.addEventListener('abort', () => dismiss(id), { once: true });
}
export const toast = {
  info: (title: string, options?: ToastOptions) => show('info', title, options),
  success: (title: string, options?: ToastOptions) => show('ok', title, options),
  warn: (title: string, options?: ToastOptions) => show('warn', title, options),
  error: (title: string, cause?: unknown, options?: Pick<ToastOptions, 'signal'>) => show('danger', title, { ...options, description: cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : undefined }),
};

function Toast({ item }: { item: ToastItem }) {
  const Icon = bannerIcon[item.tone];
  return (
    <div
      role={item.tone === 'danger' ? 'alert' : 'status'}
      onPointerEnter={() => holdToast(item.id)}
      onPointerLeave={(event) => { if (!event.currentTarget.contains(document.activeElement)) releaseToast(item.id); }}
      onFocus={() => holdToast(item.id)}
      onBlur={(event) => { if (!event.currentTarget.matches(':hover')) releaseToast(item.id); }}
      className="pointer-events-auto flex animate-[np-rise_140ms_ease-out] items-start gap-2.5 rounded-lg border border-line-strong bg-raised px-3 py-2.5 text-sm shadow-popover"
    >
      <Icon size={16} aria-hidden className={clsx('mt-0.5 shrink-0', { info: 'text-accent', ok: 'text-ok', warn: 'text-warn', danger: 'text-danger' }[item.tone])} />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{item.title}</p>
        {item.description && <p className="mt-0.5 break-words text-dim">{item.description}</p>}
        {item.action && (
          <button type="button" className="mt-1 font-medium text-accent hover:underline" onClick={() => { item.action?.run(); dismiss(item.id); }}>
            {item.action.label}
          </button>
        )}
      </div>
      <button type="button" aria-label="Dismiss" className="rounded-sm text-faint hover:text-text" onClick={() => dismiss(item.id)}>
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

export function Toaster() {
  const items = useToasts((s) => s.items);
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-[90] flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col gap-2">
      {items.map((item) => <Toast key={item.id} item={item} />)}
    </div>
  );
}
