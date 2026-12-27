'use client';
import clsx from 'clsx';
import { Popover } from './overlay';

/** Distinguishable on dark backgrounds and next to grey-scale images. */
export const STRUCTURE_COLORS = [
  '#e8d9c4', '#d9b38c', '#c98f7a', '#b5564b', '#e2574c', '#f08a5d', '#f2c14e', '#d4e157',
  '#7fc97f', '#3fa796', '#56c4db', '#4f8fd8', '#7a7fe0', '#b388eb', '#e58fc1', '#cfd8dc',
];

export function ColorPicker({ value, onChange, label, disabled }: { value: string; onChange: (color: string) => void; label: string; disabled?: boolean }) {
  return (
    <Popover
      className="w-52"
      trigger={
        <button type="button" disabled={disabled} aria-label={label} title={label} className="size-3.5 shrink-0 rounded-[3px] ring-1 ring-line-strong ring-offset-1 ring-offset-surface disabled:cursor-default" style={{ background: value }} />
      }
    >
      <div className="grid grid-cols-8 gap-1.5">
        {STRUCTURE_COLORS.map((color) => (
          <button key={color} type="button" aria-label={`Color ${color}`} className={clsx('size-4 rounded-[3px]', value.toLowerCase() === color && 'ring-2 ring-accent ring-offset-1 ring-offset-raised')} style={{ background: color }} onClick={() => onChange(color)} />
        ))}
      </div>
      <label className="mt-3 flex items-center justify-between text-[13px] text-dim">
        Custom color
        <input type="color" value={value} onChange={(event) => onChange(event.target.value)} className="h-6 w-10 cursor-pointer rounded-sm border border-line-strong bg-transparent" />
      </label>
    </Popover>
  );
}
