'use client';
import { Slider as Radix } from 'radix-ui';
import { useRef, type ReactNode } from 'react';

export interface SliderProps {
  label: ReactNode;
  value: number;
  min: number;
  max: number;
  step?: number;
  /** While dragging */
  onChange: (value: number) => void;
  /** Once, when the drag ends or a key was pressed. The value is the one that `onChange` had last: what it set is not drawn yet, so a handler must not take it from there */
  onCommit?: (value: number) => void;
  format?: (value: number) => string;
  disabled?: boolean;
  hideLabel?: boolean;
}

export function Slider({ label, value, min, max, step = 1, onChange, onCommit, format = String, disabled, hideLabel }: SliderProps) {
  const chosen = useRef<number | null>(null);
  // Radix gives the value that is drawn. That can be the one before the last move, and no commit at all comes when it is the one before the drag.
  const commit = () => {
    const last = chosen.current;
    chosen.current = null;
    if (last !== null) onCommit?.(last);
  };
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
        onValueChange={([next]) => {
          chosen.current = next;
          onChange(next);
        }}
        onValueCommit={commit}
        onLostPointerCapture={commit}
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
