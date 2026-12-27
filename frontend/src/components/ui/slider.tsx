'use client';
import { Slider as Radix } from 'radix-ui';
import type { ReactNode } from 'react';

export interface SliderProps {
  label: ReactNode;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** While dragging */
  onChange: (value: number) => void;
  /** Once, when the drag ends */
  onCommit?: (value: number) => void;
  format?: (value: number) => string;
  disabled?: boolean;
  hideLabel?: boolean;
}

export function Slider({ label, value, min, max, step = 1, onChange, onCommit, format = String, disabled, hideLabel }: SliderProps) {
  return (
    <div className={disabled ? 'opacity-50' : undefined}>
      {!hideLabel && (
        <div className="mb-1 flex items-baseline justify-between gap-2 text-[13px]">
          <span className="text-dim">{label}</span>
          <span className="num text-xs text-text">{format(value)}</span>
        </div>
      )}
      <Radix.Root
        value={[value]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onValueChange={([next]) => onChange(next)}
        onValueCommit={([next]) => onCommit?.(next)}
        className="relative flex h-4 w-full touch-none select-none items-center"
      >
        <Radix.Track className="relative h-[3px] w-full grow rounded-full bg-line-strong">
          <Radix.Range className="absolute h-full rounded-full bg-accent" />
        </Radix.Track>
        <Radix.Thumb aria-label={typeof label === 'string' ? label : undefined} aria-valuetext={format(value)} className="block size-3 rounded-full border-2 border-accent bg-surface transition-transform hover:scale-125" />
      </Radix.Root>
    </div>
  );
}
