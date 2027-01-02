'use client';
import clsx from 'clsx';
import {
  ArrowLeft, Check, CloudOff, Download, Eye, HelpCircle, IdCard, LayoutGrid, Loader2, Maximize, Moon, PanelBottom, PanelLeft, PanelRight, Redo2, Save, SlidersHorizontal, Square, Sun, TriangleAlert, Undo2,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, IconButton, Menu, Segmented, Tooltip, toast, type MenuItem } from '@/components/ui';
import { chooseTheme } from '@/lib/preferences';
import { useTheme } from '@/lib/theme';
import { checkAccess, useCase, type CaseState } from '../state/case';
import { redoStep, undoStep, useUndo } from '../state/history';
import { usePlan } from '../state/plan';
import { saveMasks, useMaskEdit, type MaskEditState } from '../state/masks';
import { hasUnsaved, save } from '../state/sync';
import { LAYOUTS, setView, useView, type LayoutKey, type Mode } from '../state/view';
import { leaveWorkspace } from '../state/workspace';
import { GROUP_ORDER, useTools } from '../tools/catalog';
import { chooseMode, chooseTool } from '../tools/choose';
import { useSmallWindow, useUi } from '../state/ui';
import { isWaiting, needsNote, saveState, USUAL_MS, type SaveState } from './save-state';
import { useWhatToSet } from './tool-settings';

const MODES: { value: Mode; label: string; tooltip: string; description: string }[] = [
  { value: 'review', label: 'Review', tooltip: 'Review images', description: 'Look at images and models, compare series, measure.' },
  { value: 'segment', label: 'Segment', tooltip: 'Segment structures', description: 'Create and correct masks on the images and turn them into surfaces.' },
  { value: 'edit', label: 'Edit model', tooltip: 'Edit surfaces', description: 'Correct the reconstructed surfaces themselves.' },
  { value: 'surgery', label: 'Surgery', tooltip: 'Simulate the operation', description: 'Incisions, craniotomy, drilling, resection and trajectories, step by step.' },
];

/** Fits a window of 600 px. Below 900 px it is set closer together, with fewer words; below 700 px the menu alone has the panels. */
export function TopBar() {
  const record = useCase((s) => s.case);
  const mode = useView((s) => s.mode);
  const { undo, redo } = useUndo();
  return (
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-line bg-surface px-2 max-[899px]:gap-0.5 max-[899px]:px-1">
      <BackLink href={record ? `/cases/${record.id}` : '/cases'} />
      <div className="min-w-22 max-w-72 leading-tight" title={record ? `${record.name} (${record.case_identifier})` : undefined}>
        <h1 className="truncate text-[13px] font-semibold">{record?.name}</h1>
        <p className="num truncate text-[11px] text-faint">{record?.case_identifier}</p>
      </div>
      {record?.contains_phi && (
        <Tooltip title="Identifying data" description="This case contains identifying data. Check that you are allowed to export it.">
          <span tabIndex={0} className="inline-flex shrink-0 items-center gap-1 rounded-sm text-[11px] font-medium text-warn"><IdCard size={16} aria-hidden /><span className="max-[959px]:sr-only">Identifying data</span></span>
        </Tooltip>
      )}
      <div className="mx-auto shrink-0">
        <Segmented ariaLabel="Mode" size="sm" value={mode} onChange={chooseMode} options={MODES} className="max-[899px]:[&_button]:px-1.5" />
      </div>
      <IconButton label={undo ? `Undo: ${undo}` : 'Undo'} shortcut="Ctrl+Z" disabled={!undo} onClick={undoStep}><Undo2 size={16} /></IconButton>
      <IconButton label={redo ? `Redo: ${redo}` : 'Redo'} shortcut="Ctrl+Shift+Z" disabled={!redo} onClick={redoStep}><Redo2 size={16} /></IconButton>
      <SaveMark />
      <span className="mx-1 h-5 w-px bg-line max-[899px]:hidden" />
      <LayoutMenu />
      <Button size="sm" variant="ghost" icon={<Download size={15} />} onClick={() => useUi.setState({ dialog: 'export' })}><span className="max-xl:sr-only">Export</span></Button>
      <IconButton label="Help and shortcuts" shortcut="?" onClick={() => useUi.setState({ dialog: 'help' })}><HelpCircle size={16} /></IconButton>
    </header>
  );
}

/** Leads to the case once everything is stored, or the user has agreed to lose what cannot be. */
function BackLink({ href }: { href: string }) {
  const router = useRouter();
  const [leaving, setLeaving] = useState(false);
  const leave = async () => {
    if (leaving) return;
    setLeaving(true);
    try {
      if (await leaveWorkspace()) router.push(href);
    } catch (error) {
      toast.error('The workstation stays open', error);
    } finally {
      setLeaving(false);
    }
  };
  return (
    <Tooltip title="Back to the case" description="Your changes are saved first. If something cannot be saved, you are asked.">
      <Link href={href} aria-label="Back to the case" aria-busy={leaving} onNavigate={(e) => { e.preventDefault(); void leave(); }} className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-dim hover:bg-raised hover:text-text">
        {leaving ? <Loader2 size={16} className="animate-[np-spin_900ms_linear_infinite]" /> : <ArrowLeft size={16} />}
      </Link>
    </Tooltip>
  );
}

const MARKS: Record<SaveState['mark'], ReactNode> = {
  saved: <Check size={14} />,
  dirty: <Save size={14} />,
  saving: <Loader2 size={14} className="animate-[np-spin_900ms_linear_infinite]" />,
  failed: <CloudOff size={14} />,
  conflict: <TriangleAlert size={14} />,
  view: <Eye size={14} />,
};
const isProblem = ({ mark }: SaveState): boolean => mark === 'failed' || mark === 'conflict';
const planFacts = ({ status, savedAt, saveError, retrying }: ReturnType<typeof usePlan.getState>) => ({ status, savedAt, saveError, retrying });
const maskFacts = ({ saving, unsaved, error, failure, conflicts }: MaskEditState) => ({ saving, unsaved: Object.keys(unsaved).length > 0, error, failure, refused: Object.keys(conflicts).length > 0 });
const accessFacts = ({ readOnly, ended }: CaseState) => ({ readOnly, ended });

function useSaveState(): SaveState {
  const plan = usePlan(useShallow(planFacts));
  const masks = useMaskEdit(useShallow(maskFacts));
  const access = useCase(useShallow(accessFacts));
  return saveState({ plan, masks, ...access, unsaved: hasUnsaved() });
}
function SaveMark() {
  const state = useSaveState();
  const { mark, text, description, act } = state;
  if (!act) {
    const [short, more] = text.split(':');
    return (
      <Tooltip title={text} description={description}>
        <span tabIndex={0} className="flex h-7 shrink-0 items-center gap-1.5 px-2 text-xs text-dim">{MARKS[mark]}<span className="max-[899px]:sr-only">{short}{more && <span className="max-xl:sr-only">:{more}</span>}</span></span>
      </Tooltip>
    );
  }
  return (
    <Tooltip title={text} description={description} shortcut="Ctrl+S">
      <button type="button" onClick={() => void saveAll()} className={clsx('flex h-7 w-[86px] shrink-0 items-center justify-center gap-1.5 rounded-md text-xs hover:bg-raised max-[899px]:w-7', isProblem(state) ? 'text-danger' : 'text-dim')}>
        {MARKS[mark]}
        <span className="max-[899px]:sr-only">{text}</span>
      </button>
    </Tooltip>
  );
}
/** The same in the line at the bottom while the bars are away, once something is not stored. A click brings them back, and does what the button does. */
export function SaveNote() {
  const away = useUi((s) => s.panesOnly);
  const state = useSaveState();
  const waiting = isWaiting(state);
  // Changes with everything that is stored, also while more is being changed.
  const stored = usePlan((s) => s.meta.revision) + useCase((s) => s.segmentations.reduce((sum, { version }) => sum + version, 0));
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setLate(true), USUAL_MS);
    return () => {
      clearTimeout(timer);
      setLate(false);
    };
  }, [waiting, stored]);
  const back = () => {
    useUi.setState({ panesOnly: false });
    void saveAll();
  };
  return (
    <span role="status" className="contents">
      {away && needsNote(state, late) && (
        <Tooltip title={state.text} description={state.description} side="top">
          <button type="button" onClick={back} className={clsx('flex shrink-0 items-center gap-1.5 font-medium hover:underline', isProblem(state) ? 'text-danger' : 'text-dim')}>{MARKS[state.mark]}{state.text}</button>
        </Tooltip>
      )}
    </span>
  );
}
const store = (): Promise<unknown> => Promise.all([save(), saveMasks()]);
/** The save button and Ctrl+S: stores the plan and the masks, or leads to what has to be decided first. */
export async function saveAll(): Promise<void> {
  const { act } = saveState({ plan: planFacts(usePlan.getState()), masks: maskFacts(useMaskEdit.getState()), ...accessFacts(useCase.getState()), unsaved: hasUnsaved() });
  if (act === 'save') await store();
  else if (act === 'decide') useUi.setState({ dialog: 'conflict' });
  else if (act === 'mask') showRefusedMask();
  else if (act === 'access') {
    // The right to change the case may have come back. What had to wait is stored then.
    await checkAccess().then(() => (useCase.getState().readOnly ? undefined : store()), (error: unknown) => void toast.error('The case could not be checked', error));
  }
}
/** The panel of the segmentation has the ways out. */
function showRefusedMask(): void {
  const [id] = Object.keys(useMaskEdit.getState().conflicts);
  chooseMode('segment');
  setView({ selectedSegmentation: id });
  useUi.getState().show('right');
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
    { label: 'Only the views', icon: <Square size={14} />, shortcut: 'Shift+Z', onSelect: () => useUi.setState({ panesOnly: true }) },
    { label: 'Full screen', icon: <Maximize size={14} />, shortcut: 'Shift+F', onSelect: toggleFullscreen },
    { label: theme === 'dark' ? 'Light interface' : 'Dark interface', icon: theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />, onSelect: () => chooseTheme(theme === 'dark' ? 'light' : 'dark') },
  ];
  return (
    <>
      <div className="flex shrink-0 max-[699px]:hidden">
        <IconButton label="Anatomy panel" shortcut="[" active={panels.left} onClick={() => useUi.getState().toggle('left')}><PanelLeft size={16} /></IconButton>
        <IconButton label="Timeline" shortcut="\" active={panels.bottom} onClick={() => useUi.getState().toggle('bottom')}><PanelBottom size={16} /></IconButton>
        <IconButton label="Properties panel" shortcut="]" active={panels.right} onClick={() => useUi.getState().toggle('right')}><PanelRight size={16} /></IconButton>
      </div>
      <Menu align="end" trigger={<Button size="sm" variant="ghost" icon={<LayoutGrid size={15} />}><span className="max-xl:sr-only">Layout</span></Button>} items={items} />
    </>
  );
}
export function toggleFullscreen(): void {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen().catch(() => undefined);
}

/** Tools of the active mode, and in a small window the way to their settings. */
export const ToolBar = () => (
  <section aria-label="Tools of this mode" className="flex h-10 shrink-0 items-center border-b border-line bg-surface">
    <Tools />
    <OpenSettings />
  </section>
);

/** Where there is no room for the names of all tools, only the chosen one keeps its name. Nothing is drawn in between. */
function useNames(bar: RefObject<HTMLElement | null>, tools: string) {
  useLayoutEffect(() => {
    const row = bar.current;
    if (!row) return;
    const fit = () => {
      row.dataset.names = 'all';
      if (row.scrollWidth > row.clientWidth) row.dataset.names = 'chosen';
    };
    const observer = new ResizeObserver(fit); // calls it at once as well
    observer.observe(row);
    return () => observer.disconnect();
  }, [bar, tools]);
}

function Tools() {
  const { mode, tool } = useView(useShallow((s) => ({ mode: s.mode, tool: s.tool })));
  const readOnly = useCase((s) => s.readOnly);
  const tools = useTools(mode);
  const groups = GROUP_ORDER.map((group) => tools.filter((t) => t.group === group)).filter((g) => g.length);
  const bar = useRef<HTMLDivElement>(null);
  const small = useSmallWindow();
  const right = useUi((s) => s.panels.right);
  useNames(bar, tools.map((t) => t.id).join());
  // The chosen tool stays in sight, also when the button for its settings takes room beside it.
  useEffect(() => {
    if (tool !== 'navigate') bar.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tool, small, right]);
  return (
    <div ref={bar} role="toolbar" aria-label="Tools" className="group/tools scroll-slim flex h-full min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden px-2">
      {groups.map((group, i) => (
        <div key={group[0].group} className="flex shrink-0 items-center gap-0.5">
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
                  {wide && <span className={clsx(tool !== t.id && 'group-data-[names=chosen]/tools:hidden')}>{t.label}</span>}
                </button>
              </Tooltip>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** In a small window the panel on the right is closed until somebody asks for it. Without a keyboard, nothing else leads to the button that applies a tool. */
function OpenSettings() {
  const what = useWhatToSet();
  const small = useSmallWindow();
  const { open, show } = useUi(useShallow((s) => ({ open: s.panels.right, show: s.show })));
  if (!what || !small || open) return null;
  return <Button size="sm" className="mx-2" icon={<SlidersHorizontal size={15} aria-hidden />} onClick={() => show('right')}>{what}: settings</Button>;
}
