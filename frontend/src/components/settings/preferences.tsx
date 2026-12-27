'use client';
import clsx from 'clsx';
import { RadioGroup } from 'radix-ui';
import type { ReactNode } from 'react';
import { SettingsBlock } from '@/components/shell/section-page';
import { Segmented, toast } from '@/components/ui';
import { chooseTheme, usePreferences, type DefaultLayout } from '@/lib/preferences';
import { useTheme } from '@/lib/theme';

const Pane = ({ x, y, w, h, main }: { x: number; y: number; w: number; h: number; main?: boolean }) => (
  <rect x={x + 0.5} y={y + 0.5} width={w - 1} height={h - 1} rx="1.5" className={main ? 'fill-accent-soft stroke-accent' : 'fill-raised stroke-line-strong'} />
);
const layouts: { value: DefaultLayout; label: string; description: string; picture: ReactNode }[] = [
  { value: 'quad', label: 'Four views', description: 'Axial, coronal, sagittal and 3D', picture: <><Pane x={0} y={0} w={35} h={22} /><Pane x={37} y={0} w={35} h={22} /><Pane x={0} y={24} w={35} h={22} /><Pane x={37} y={24} w={35} h={22} main /></> },
  { value: '3d', label: 'Large 3D view', description: 'Models first, slices beside them', picture: <><Pane x={0} y={0} w={50} h={46} main /><Pane x={52} y={0} w={20} h={14} /><Pane x={52} y={16} w={20} h={14} /><Pane x={52} y={32} w={20} h={14} /></> },
  { value: 'slices', label: 'Slices only', description: 'Three planes side by side', picture: <><Pane x={0} y={0} w={23} h={46} /><Pane x={25} y={0} w={22} h={46} /><Pane x={49} y={0} w={23} h={46} /></> },
];

export function PreferenceSettings() {
  const theme = useTheme();
  const preferences = usePreferences((s) => s.preferences);
  const update = usePreferences((s) => s.update);
  const save = (change: Parameters<typeof update>[0]) => update(change).catch((cause) => toast.error('The preference was not saved', cause));
  return (
    <>
      <SettingsBlock title="Appearance" description="Dark is easier on the eyes in a reading room. Images and models look the same in both.">
        <Segmented ariaLabel="Appearance" value={theme} onChange={chooseTheme} options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]} />
      </SettingsBlock>
      <SettingsBlock title="Workstation layout" description="How a case is arranged when you open it for the first time. After that, each case remembers how you left it.">
        <RadioGroup.Root aria-label="Workstation layout" value={preferences?.default_layout ?? 'quad'} onValueChange={(value) => void save({ default_layout: value as DefaultLayout })} className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {layouts.map((layout) => (
            <RadioGroup.Item key={layout.value} value={layout.value} className={clsx('rounded-lg border border-line bg-surface p-3 text-left transition-colors hover:border-line-strong data-[state=checked]:border-accent')}>
              <svg viewBox="0 0 72 46" aria-hidden className="w-full max-w-36">{layout.picture}</svg>
              <span className="mt-2.5 block font-medium">{layout.label}</span>
              <span className="block text-[13px] text-dim">{layout.description}</span>
            </RadioGroup.Item>
          ))}
        </RadioGroup.Root>
      </SettingsBlock>
      <SettingsBlock title="Case list">
        <Segmented ariaLabel="Case list" value={preferences?.case_view ?? 'grid'} onChange={(value) => void save({ case_view: value })} options={[{ value: 'grid', label: 'Cards' }, { value: 'table', label: 'Table' }]} />
      </SettingsBlock>
    </>
  );
}
