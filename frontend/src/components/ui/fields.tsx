'use client';
import clsx from 'clsx';
import { Check, ChevronDown } from 'lucide-react';
import { Checkbox as RadixCheckbox, Select as RadixSelect, Switch as RadixSwitch } from 'radix-ui';
import { useId, useRef, useState, type InputHTMLAttributes, type ReactNode, type Ref, type TextareaHTMLAttributes } from 'react';

interface FieldFrameProps { label?: ReactNode; hint?: ReactNode; error?: ReactNode; required?: boolean; className?: string }

function FieldFrame({ id, label, hint, error, required, className, children }: FieldFrameProps & { id: string; children: ReactNode }) {
  return (
    <div className={className}>
      {label && (
        <label htmlFor={id} className="mb-1 block text-[13px] font-medium text-text">
          {label}
          {!required && required !== undefined && <span className="ml-1.5 font-normal text-faint">optional</span>}
        </label>
      )}
      {children}
      {error ? (
        <p id={`${id}-note`} role="alert" className="mt-1 text-[13px] text-danger">{error}</p>
      ) : hint ? (
        <p id={`${id}-note`} className="mt-1 text-[13px] text-faint">{hint}</p>
      ) : null}
    </div>
  );
}

export type TextFieldProps = FieldFrameProps & InputHTMLAttributes<HTMLInputElement> & { small?: boolean; trailing?: ReactNode; ref?: Ref<HTMLInputElement> };
export function TextField({ label, hint, error, required, className, small, trailing, id: givenId, ...input }: TextFieldProps) {
  const autoId = useId();
  const id = givenId ?? autoId;
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error} required={required} className={className}>
      <div className="relative">
        <input id={id} required={required} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? `${id}-note` : undefined} className={clsx('control', small && 'control-sm', trailing && 'pr-10')} {...input} />
        {trailing && <div className="absolute inset-y-0 right-1.5 flex items-center">{trailing}</div>}
      </div>
    </FieldFrame>
  );
}

export function TextArea({ label, hint, error, required, className, id: givenId, rows = 3, ...textarea }: FieldFrameProps & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const autoId = useId();
  const id = givenId ?? autoId;
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error} required={required} className={className}>
      <textarea id={id} rows={rows} required={required} aria-invalid={error ? true : undefined} aria-describedby={error || hint ? `${id}-note` : undefined} className="control h-auto resize-y py-2 leading-normal" {...textarea} />
    </FieldFrame>
  );
}

export interface SelectOption { value: string; label: ReactNode; description?: ReactNode; disabled?: boolean }
export function SelectField({
  label, hint, error, required, className, value, onChange, options, placeholder = 'Choose', disabled, small, ariaLabel,
}: FieldFrameProps & {
  value: string | null | undefined;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  small?: boolean;
  ariaLabel?: string;
}) {
  const id = useId();
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error} required={required} className={className}>
      <RadixSelect.Root value={value ?? ''} onValueChange={onChange} disabled={disabled}>
        <RadixSelect.Trigger id={id} aria-label={ariaLabel} aria-invalid={error ? true : undefined} className={clsx('control flex items-center justify-between gap-2 text-left', small && 'control-sm')}>
          <span className="truncate"><RadixSelect.Value placeholder={<span className="text-faint">{placeholder}</span>} /></span>
          <RadixSelect.Icon><ChevronDown size={14} className="text-faint" aria-hidden /></RadixSelect.Icon>
        </RadixSelect.Trigger>
        <RadixSelect.Portal>
          <RadixSelect.Content position="popper" sideOffset={4} collisionPadding={8} className="z-[75] max-h-[min(22rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-lg border border-line-strong bg-raised shadow-popover">
            <RadixSelect.Viewport className="p-1">
              {options.map((option) => (
                <RadixSelect.Item key={option.value} value={option.value} disabled={option.disabled} className="relative cursor-pointer select-none rounded-md py-1.5 pl-7 pr-3 text-sm outline-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 data-[highlighted]:bg-accent-soft">
                  <RadixSelect.ItemIndicator className="absolute left-2 top-2"><Check size={13} className="text-accent" aria-hidden /></RadixSelect.ItemIndicator>
                  <RadixSelect.ItemText>{option.label}</RadixSelect.ItemText>
                  {option.description && <span className="block text-[13px] text-faint">{option.description}</span>}
                </RadixSelect.Item>
              ))}
            </RadixSelect.Viewport>
          </RadixSelect.Content>
        </RadixSelect.Portal>
      </RadixSelect.Root>
    </FieldFrame>
  );
}

/** Numeric entry that accepts free typing and commits a clamped value on Enter or blur. */
export function NumberField({
  label, hint, error, className, value, onChange, min = -Infinity, max = Infinity, step = 1, decimals = 1, unit, disabled, small = true, ariaLabel,
}: FieldFrameProps & {
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  decimals?: number;
  unit?: string;
  disabled?: boolean;
  small?: boolean;
  ariaLabel?: string;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value.toFixed(decimals);
  const cancelled = useRef(false);
  const apply = (next: number) => onChange(Math.min(max, Math.max(min, Number(next.toFixed(6)))));
  const commit = () => {
    if (draft !== null && !cancelled.current) {
      const parsed = Number.parseFloat(draft.replace(',', '.'));
      if (Number.isFinite(parsed)) apply(parsed);
    }
    cancelled.current = false;
    setDraft(null);
  };
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error} className={className}>
      <div className="relative">
        <input
          id={id}
          aria-label={ariaLabel}
          inputMode="decimal"
          disabled={disabled}
          className={clsx('control num text-right', small && 'control-sm', unit && (unit.length > 2 ? 'pr-10' : 'pr-8'))}
          value={shown}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            event.stopPropagation(); // tool shortcuts must not fire while typing
            if (event.key === 'Enter') event.currentTarget.blur();
            else if (event.key === 'Escape') {
              cancelled.current = true;
              event.currentTarget.blur();
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              setDraft(null);
              apply(value + (event.key === 'ArrowUp' ? 1 : -1) * step * (event.shiftKey ? 10 : 1));
            }
          }}
        />
        {unit && <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-faint">{unit}</span>}
      </div>
    </FieldFrame>
  );
}

export function Checkbox({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: ReactNode; description?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5">
      <RadixCheckbox.Root id={id} checked={checked} onCheckedChange={(state) => onChange(state === true)} disabled={disabled} className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border border-line-strong bg-surface data-[state=checked]:border-accent data-[state=checked]:bg-accent disabled:opacity-45">
        <RadixCheckbox.Indicator><Check size={12} strokeWidth={3} className="text-accent-ink" aria-hidden /></RadixCheckbox.Indicator>
      </RadixCheckbox.Root>
      <label htmlFor={id} className={clsx('text-sm', !disabled && 'cursor-pointer')}>
        <span className={clsx(disabled && 'opacity-55')}>{label}</span>
        {description && <span className="block text-[13px] text-dim">{description}</span>}
      </label>
    </div>
  );
}

export function Switch({ checked, onChange, label, description, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: ReactNode; description?: ReactNode; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <label htmlFor={id} className={clsx('text-sm', !disabled && 'cursor-pointer')}>
        <span className={clsx('font-medium', disabled && 'opacity-55')}>{label}</span>
        {description && <span className="block text-[13px] text-dim">{description}</span>}
      </label>
      <RadixSwitch.Root id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full border border-line-strong bg-raised transition-colors data-[state=checked]:border-accent data-[state=checked]:bg-accent disabled:cursor-not-allowed disabled:opacity-45">
        <RadixSwitch.Thumb className="block size-3.5 translate-x-0.5 rounded-full bg-dim transition-transform data-[state=checked]:translate-x-[18px] data-[state=checked]:bg-accent-ink" />
      </RadixSwitch.Root>
    </div>
  );
}
