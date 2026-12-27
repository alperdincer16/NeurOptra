'use client';
import clsx from 'clsx';
import {
  ArrowLeft, Check, CloudOff, Download, HelpCircle, LayoutGrid, Loader2, Maximize, Moon, PanelBottom, PanelLeft, PanelRight, Redo2, Save, Sun, TriangleAlert, Undo2,
} from 'lucide-react';
import Link from 'next/link';
import { useShallow } from 'zustand/react/shallow';
import { Button, IconButton, Menu, Segmented, Tooltip, type MenuItem } from '@/components/ui';
import { formatDateTime } from '@/lib/format';
import { chooseTheme } from '@/lib/preferences';
import { useTheme } from '@/lib/theme';
import { useCase } from '../state/case';
import { redoStep, undoStep, useUndo } from '../state/history';
import { usePlan } from '../state/plan';
import { saveMasks, useMaskEdit } from '../state/masks';
import { save } from '../state/sync';
import { LAYOUTS, setView, useView, type LayoutKey, type Mode } from '../state/view';
import { GROUP_ORDER, TOOLS } from '../tools/catalog';
import { chooseMode, chooseTool } from '../tools/choose';
import { useUi } from '../state/ui';

const MODES: { value: Mode; label: string; tooltip: string; description: string }[] = [
  { value: 'review', label: 'Review', tooltip: 'Review images', description: 'Look at images and models, compare series, measure.' },
  { value: 'segment', label: 'Segment', tooltip: 'Segment structures', description: 'Create and correct masks on the images and turn them into surfaces.' },
  { value: 'edit', label: 'Edit model', tooltip: 'Edit surfaces', description: 'Correct the reconstructed surfaces themselves.' },
  { value: 'surgery', label: 'Surgery', tooltip: 'Simulate the operation', description: 'Incisions, craniotomy, drilling, resection and trajectories, step by step.' },
];

export function TopBar() {
  const record = useCase((s) => s.case);
  const mode = useView((s) => s.mode);
  const { undo, redo } = useUndo();
  return (
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-surface px-2">
      <Tooltip title="Back to the case" description="Everything is saved before the workstation closes.">
        <Link href={record ? `/cases/${record.id}` : '/cases'} aria-label="Back to the case" className="inline-flex size-8 items-center justify-center rounded-md text-dim hover:bg-raised hover:text-text"><ArrowLeft size={16} /></Link>
      </Tooltip>
      <div className="min-w-0 max-w-72 shrink leading-tight">
        <p className="truncate text-[13px] font-semibold">{record?.name}</p>
        <p className="num truncate text-[11px] text-faint">{record?.case_identifier}</p>
      </div>
      <div className="mx-auto pl-2">
        <Segmented ariaLabel="Mode" size="sm" value={mode} onChange={chooseMode} options={MODES} />
      </div>
      <IconButton label={undo ? `Undo: ${undo}` : 'Undo'} shortcut="Ctrl+Z" disabled={!undo} onClick={undoStep}><Undo2 size={16} /></IconButton>
      <IconButton label={redo ? `Redo: ${redo}` : 'Redo'} shortcut="Ctrl+Shift+Z" disabled={!redo} onClick={redoStep}><Redo2 size={16} /></IconButton>
      <SaveState />
      <span className="mx-1 h-5 w-px bg-line" />
      <LayoutMenu />
      <Button size="sm" variant="ghost" icon={<Download size={15} />} onClick={() => useUi.setState({ dialog: 'export' })}><span className="max-xl:sr-only">Export</span></Button>
      <IconButton label="Help and shortcuts" shortcut="?" onClick={() => useUi.setState({ dialog: 'help' })}><HelpCircle size={16} /></IconButton>
    </header>
  );
}

/** One state for the plan and the masks, which are stored separately. */
function SaveState() {
  const plan = usePlan(useShallow((s) => ({ status: s.status, savedAt: s.savedAt, saveError: s.saveError })));
  const masks = useMaskEdit(useShallow((s) => ({ saving: s.saving, error: s.error, unsaved: Object.keys(s.unsaved).length > 0 })));
  const readOnly = useCase((s) => s.readOnly);
  const { savedAt } = plan;
  const status = plan.status === 'conflict' || plan.status === 'failed' ? plan.status : masks.error ? 'failed' : plan.status === 'saving' || masks.saving ? 'saving' : masks.unsaved ? 'dirty' : plan.status;
  const saveError = plan.saveError ?? masks.error;
  if (readOnly) return <span className="px-2 text-xs text-dim">View only: changes are not saved</span>;
  const [icon, text, description] =
    status === 'saving' ? [<Loader2 key="i" size={14} className="animate-[np-spin_900ms_linear_infinite]" />, 'Saving', 'The plan is being stored.']
    : status === 'dirty' ? [<Save key="i" size={14} />, 'Unsaved', 'Saved automatically in a few seconds. Click to save now.']
    : status === 'failed' ? [<CloudOff key="i" size={14} />, 'Not saved', `${saveError ?? ''} Your work is kept here and saved as soon as possible. Click to try now.`]
    : status === 'conflict' ? [<TriangleAlert key="i" size={14} />, 'Conflict', saveError ?? '']
    : [<Check key="i" size={14} />, 'Saved', savedAt ? `Last change stored ${formatDateTime(savedAt)}.` : 'Nothing to store yet.'];
  return (
    <Tooltip title={text} description={description} shortcut="Ctrl+S">
      <button type="button" onClick={() => (status === 'conflict' ? useUi.setState({ dialog: 'conflict' }) : void saveAll())} className={clsx('flex h-7 w-[86px] items-center justify-center gap-1.5 rounded-md text-xs hover:bg-raised', status === 'failed' || status === 'conflict' ? 'text-danger' : 'text-dim')}>
        {icon}
        {text}
      </button>
    </Tooltip>
  );
}

function LayoutMenu() {
  const layout = useView((s) => s.layout);
  const theme = useTheme();
  const panels = useUi((s) => s.panels);
  const items: MenuItem[] = [
    { kind: 'label', label: 'Arrangement' },
    ...(Object.keys(LAYOUTS) as LayoutKey[]).map((key): MenuItem => ({ label: LAYOUTS[key].label, checked: layout === key, onSelect: () => setView({ layout: key }) })),
    { kind: 'separator' },
    { label: 'Anatomy panel', checked: panels.left, shortcut: '[', onSelect: () => useUi.getState().toggle('left') },
    { label: 'Properties panel', checked: panels.right, shortcut: ']', onSelect: () => useUi.getState().toggle('right') },
    { label: 'Timeline', checked: panels.bottom, shortcut: '\\', onSelect: () => useUi.getState().toggle('bottom') },
    { kind: 'separator' },
    { label: 'Full screen', icon: <Maximize size={14} />, shortcut: 'Shift+F', onSelect: toggleFullscreen },
    { label: theme === 'dark' ? 'Light interface' : 'Dark interface', icon: theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />, onSelect: () => chooseTheme(theme === 'dark' ? 'light' : 'dark') },
  ];
  return (
    <>
      <div className="flex max-lg:hidden">
        <IconButton label="Anatomy panel" shortcut="[" active={panels.left} onClick={() => useUi.getState().toggle('left')}><PanelLeft size={16} /></IconButton>
        <IconButton label="Timeline" shortcut="\" active={panels.bottom} onClick={() => useUi.getState().toggle('bottom')}><PanelBottom size={16} /></IconButton>
        <IconButton label="Properties panel" shortcut="]" active={panels.right} onClick={() => useUi.getState().toggle('right')}><PanelRight size={16} /></IconButton>
      </div>
      <Menu align="end" trigger={<Button size="sm" variant="ghost" icon={<LayoutGrid size={15} />}><span className="max-xl:sr-only">Layout</span></Button>} items={items} />
    </>
  );
}
export const saveAll = (): Promise<unknown> => Promise.all([save(), saveMasks()]);
export function toggleFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().catch(() => undefined);
}

/** Tools of the active mode. */
export function ToolBar() {
  const { mode, tool } = useView(useShallow((s) => ({ mode: s.mode, tool: s.tool })));
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const readOnly = useCase((s) => s.readOnly);
  const tools = TOOLS.filter((t) => t.modes.includes(mode) && (!t.region || (t.region === 'spinal') === spinal));
  const groups = GROUP_ORDER.map((group) => tools.filter((t) => t.group === group)).filter((g) => g.length);
  return (
    <div role="toolbar" aria-label="Tools" className="scroll-slim flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-surface px-2">
      {groups.map((group, i) => (
        <div key={group[0].group} className="flex items-center gap-0.5">
          {i > 0 && <span className="mx-1.5 h-5 w-px bg-line" />}
          {group.map((t) => {
            const wide = t.group !== 'view' && t.group !== 'measure';
            const blocked = readOnly && t.edits && t.group !== 'measure';
            return (
              <Tooltip key={t.id} title={t.label} description={blocked ? 'You can view this case but not change it.' : t.description} shortcut={t.shortcut}>
                <button
                  type="button"
                  aria-label={t.label}
                  aria-pressed={tool === t.id}
                  aria-disabled={blocked || undefined}
                  onClick={() => !blocked && chooseTool(t.id)}
                  className={clsx(
                    'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md text-[13px] transition-colors duration-100',
                    wide ? 'px-2' : 'w-8 justify-center',
                    blocked ? 'opacity-40' : tool === t.id ? 'bg-accent-soft text-accent' : 'text-dim hover:bg-raised hover:text-text',
                  )}
                >
                  <t.icon size={16} aria-hidden />
                  {wide && <span>{t.label}</span>}
                </button>
              </Tooltip>
            );
          })}
        </div>
      ))}
    </div>
  );
}
