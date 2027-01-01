'use client';
import clsx from 'clsx';
import { X } from 'lucide-react';
import { ContextMenu as RadixContext, Dialog as RadixDialog, DropdownMenu as RadixMenu, Popover as RadixPopover } from 'radix-ui';
import { useRef, useState, type ReactElement, type ReactNode } from 'react';
import { create } from 'zustand';
import { Button } from './button';
import { Kbd } from './feedback';
import { TextField } from './fields';

/** Starts in the first field, or at the first button of the footer: never at the button that closes the dialog. */
function focusContent(event: Event) {
  const content = event.currentTarget as HTMLElement;
  const enabled = ':is(input:not([type=hidden]), textarea, button, [href]):not(:disabled)';
  const first = content.querySelector<HTMLElement>(`[data-body] ${enabled}`) ?? content.querySelector<HTMLElement>(`[data-footer] ${enabled}`);
  if (!first) return;
  event.preventDefault();
  first.focus();
}

/** What the focus came from: the button that opened a dialog, or the button of the menu it was chosen from. */
function openerOf(from: EventTarget | null): HTMLElement | null {
  if (!(from instanceof HTMLElement)) return null;
  return document.getElementById(from.closest('[role=menu]')?.getAttribute('aria-labelledby') ?? '') ?? from;
}

export function Dialog({ open, onOpenChange, title, description, children, footer, size = 'md', preventClose }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  preventClose?: boolean;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => (preventClose && !next ? undefined : onOpenChange(next))}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-[60] animate-[np-fade_120ms] bg-overlay" />
        <RadixDialog.Content
          aria-describedby={description ? undefined : ''}
          onOpenAutoFocus={focusContent}
          onFocus={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) opener.current ??= openerOf(event.relatedTarget);
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            opener.current?.focus();
            opener.current = null;
          }}
          onKeyDown={(event) => event.key !== 'Escape' && event.stopPropagation()}
          className={clsx(
            'fixed left-1/2 top-1/2 z-[61] flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-line-strong bg-surface shadow-popover outline-none',
            { sm: 'max-w-sm', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-5xl' }[size],
          )}
        >
          <div className="flex items-start justify-between gap-4 px-5 pb-1 pt-4">
            <div>
              <RadixDialog.Title className="text-base font-semibold">{title}</RadixDialog.Title>
              {description && <RadixDialog.Description className="mt-1 text-sm text-dim">{description}</RadixDialog.Description>}
            </div>
            {!preventClose && (
              <RadixDialog.Close aria-label="Close" className="-mr-1.5 rounded-md p-1.5 text-faint hover:bg-raised hover:text-text"><X size={16} aria-hidden /></RadixDialog.Close>
            )}
          </div>
          <div data-body className="scroll-slim min-h-0 flex-1 overflow-y-auto px-5 py-3">{children}</div>
          {footer && <div data-footer className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

// -------------------------------------------------- confirm() as a promise

interface ConfirmRequest {
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  /** The user must type this text first */
  typeToConfirm?: string;
}
const useConfirm = create<{ request: ConfirmRequest | null; resolve: ((ok: boolean) => void) | null }>(() => ({ request: null, resolve: null }));

/** `over` closes the question like a Cancel, for when there is nothing to decide any more. */
export function confirm(request: ConfirmRequest, over?: AbortSignal): Promise<boolean> {
  useConfirm.getState().resolve?.(false);
  return new Promise((resolve) => {
    useConfirm.setState({ request, resolve });
    over?.addEventListener('abort', () => {
      resolve(false);
      if (useConfirm.getState().request === request) useConfirm.setState({ request: null, resolve: null });
    }, { once: true });
  });
}

export function ConfirmHost() {
  const { request, resolve } = useConfirm();
  const [typed, setTyped] = useState('');
  const finish = (ok: boolean) => {
    resolve?.(ok);
    setTyped('');
    useConfirm.setState({ request: null, resolve: null });
  };
  const blocked = !!request?.typeToConfirm && typed.trim() !== request.typeToConfirm;
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(open) => !open && finish(false)}
      title={request?.title ?? ''}
      size="sm"
      footer={
        <>
          <Button onClick={() => finish(false)}>Cancel</Button>
          <Button variant={request?.danger ? 'danger' : 'primary'} disabled={blocked} onClick={() => finish(true)}>{request?.confirmLabel}</Button>
        </>
      }
    >
      <div className="text-sm text-dim">{request?.body}</div>
      {request?.typeToConfirm && (
        <TextField className="mt-3" label={<>Type <span className="num">{request.typeToConfirm}</span> to confirm</>} value={typed} onChange={(event) => setTyped(event.target.value)} autoFocus autoComplete="off" />
      )}
    </Dialog>
  );
}

// ------------------------------------------------------------------ menus

export type MenuItem =
  | {
      kind?: 'item';
      label: ReactNode;
      /** Below the label: why the entry is off, or what is special about it */
      description?: ReactNode;
      /** Id of an element of the menu that this entry is read out with */
      describedBy?: string;
      icon?: ReactNode;
      shortcut?: string;
      onSelect: () => void;
      disabled?: boolean;
      danger?: boolean;
      checked?: boolean;
    }
  | { kind: 'separator' }
  | { kind: 'label'; label: ReactNode };

const menuBox = 'z-[75] min-w-48 rounded-lg border border-line-strong bg-raised p-1 shadow-popover';
const menuRow = 'flex cursor-pointer select-none items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm outline-none data-[disabled]:cursor-not-allowed data-[highlighted]:bg-accent-soft';

function renderItems(items: MenuItem[], parts: Pick<typeof RadixMenu, 'Item' | 'Separator' | 'Label' | 'CheckboxItem'>) {
  const icons = items.some((item) => (item.kind ?? 'item') === 'item' && 'label' in item && ('icon' in item || 'checked' in item));
  return items.map((item, index) => {
    if (item.kind === 'separator') return <parts.Separator key={index} className="my-1 h-px bg-line" />;
    if (item.kind === 'label') return <parts.Label key={index} className="px-2.5 pb-0.5 pt-1.5 text-xs text-faint">{item.label}</parts.Label>;
    // An entry that is off fades, but not the words that say why.
    const faded = item.disabled ? 'opacity-45' : undefined;
    const content = (
      <>
        {icons && <span className={clsx('flex size-4 items-center justify-center text-dim', faded)}>{item.checked ? '✓' : item.icon}</span>}
        <span className="flex-1">
          <span className={faded}>{item.label}</span>
          {item.description && <span className="block max-w-56 text-[13px] leading-snug text-dim">{item.description}</span>}
        </span>
        {item.shortcut && <span className={faded}><Kbd>{item.shortcut}</Kbd></span>}
      </>
    );
    const className = clsx(menuRow, item.danger && 'text-danger');
    return item.checked !== undefined ? (
      <parts.CheckboxItem key={index} checked={item.checked} disabled={item.disabled} onSelect={item.onSelect} aria-describedby={item.describedBy} className={className}>{content}</parts.CheckboxItem>
    ) : (
      <parts.Item key={index} disabled={item.disabled} onSelect={item.onSelect} aria-describedby={item.describedBy} className={className}>{content}</parts.Item>
    );
  });
}

export function Menu({ trigger, items, align = 'start', side = 'bottom' }: { trigger: ReactElement; items: MenuItem[]; align?: 'start' | 'center' | 'end'; side?: 'top' | 'right' | 'bottom' | 'left' }) {
  return (
    <RadixMenu.Root>
      <RadixMenu.Trigger asChild>{trigger}</RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content align={align} side={side} sideOffset={4} collisionPadding={8} className={menuBox}>{renderItems(items, RadixMenu)}</RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}

export function ContextMenu({ items, children }: { items: MenuItem[]; children: ReactElement }) {
  return (
    <RadixContext.Root>
      <RadixContext.Trigger asChild>{children}</RadixContext.Trigger>
      <RadixContext.Portal>
        <RadixContext.Content collisionPadding={8} className={menuBox}>{renderItems(items, RadixContext as unknown as typeof RadixMenu)}</RadixContext.Content>
      </RadixContext.Portal>
    </RadixContext.Root>
  );
}

export function Popover({ trigger, children, align = 'start', side = 'bottom', className, open, onOpenChange }: { trigger: ReactElement; children: ReactNode; align?: 'start' | 'center' | 'end'; side?: 'top' | 'right' | 'bottom' | 'left'; className?: string; open?: boolean; onOpenChange?: (open: boolean) => void }) {
  return (
    <RadixPopover.Root open={open} onOpenChange={onOpenChange}>
      <RadixPopover.Trigger asChild>{trigger}</RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content align={align} side={side} sideOffset={6} collisionPadding={8} className={clsx('z-[70] rounded-lg border border-line-strong bg-raised p-3 shadow-popover outline-none', className ?? 'w-72')}>{children}</RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}
