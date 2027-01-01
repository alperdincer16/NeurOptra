'use client';
import clsx from 'clsx';
import { useRouter } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { useShallow } from 'zustand/react/shallow';
import { Button, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { useGraphicsLost } from './hooks';
import { session } from './session';
import { useCase } from './state/case';
import { useBusy } from './state/operations';
import { enterPanel, useSmallWindow, useUi, type PanelKey } from './state/ui';
import { useView } from './state/view';
import { openWorkspace } from './state/workspace';
import { AnatomyPanel } from './panels/anatomy';
import { Dialogs } from './panels/dialogs';
import { Inspector } from './panels/inspector';
import { Kept } from './panels/kept';
import { SaveNote, ToolBar, TopBar } from './panels/top-bar';
import { useShortcuts } from './shortcuts';
import { BottomPanel } from './timeline/bottom-panel';
import { openComment } from './timeline/open-comment';
import { Viewport } from './views/viewport';
import './tools/acpc';
import './tools/basic';
import './tools/edit';
import './tools/outline';
import './tools/remove';
import './tools/segment';
import './tools/trajectory';

export function Workstation({ caseId, planId, commentId }: { caseId: string; planId: string | null; commentId: string | null }) {
  // Another case can still be there for a moment: what was done in it is being stored.
  const status = useCase((s) => (s.status === 'ready' && s.case?.id !== caseId ? 'loading' : s.status));
  const error = useCase((s) => s.error);
  const role = useAuth((s) => s.auth?.user?.role ?? 'viewer');
  const [attempt, setAttempt] = useState(0);
  const router = useRouter();
  // The plan in the address only decides what is opened first; switching plans happens inside.
  const [firstPlan] = useState(planId);
  const [firstComment] = useState(commentId);

  useEffect(() => {
    if (!('WebGL2RenderingContext' in window)) {
      useCase.setState({ status: 'error', error: 'This browser has no WebGL 2. Use a current version of Chrome, Edge, Firefox or Safari and allow hardware acceleration.' });
      return;
    }
    const controller = new AbortController();
    const opened = openWorkspace(caseId, firstPlan, role, controller.signal);
    if (firstComment) void opened.then(() => openComment(caseId, firstComment, controller.signal));
    return () => {
      controller.abort();
      void opened.then((close) => close());
    };
  }, [caseId, firstPlan, firstComment, role, attempt]);

  if (status === 'error') {
    return (
      <div className="flex h-dvh items-center justify-center bg-bg">
        <EmptyState title="The workstation could not open this case" action={<div className="flex gap-2"><Button variant="primary" onClick={() => { useCase.setState({ status: 'loading', error: null }); setAttempt((n) => n + 1); }}>Try again</Button><Button onClick={() => router.push('/cases')}>All cases</Button></div>}>
          {error}
        </EmptyState>
      </div>
    );
  }
  if (status === 'loading') {
    return (
      <div className="flex h-dvh items-center justify-center gap-3 bg-bg text-dim">
        <Spinner size={18} /> Opening the case
      </div>
    );
  }
  return <Desk />;
}

/** A line of 3 px between two panels that can be taken from a few more on both sides */
const separator = 'relative z-1 bg-line transition-colors after:absolute hover:bg-accent data-[separator=active]:bg-accent focus-visible:bg-accent focus-visible:outline-none';
const upright = `w-[3px] after:inset-y-0 after:-inset-x-1 pointer-coarse:after:-inset-x-2.5 ${separator}`;
const level = `h-[3px] after:inset-x-0 after:-inset-y-1 pointer-coarse:after:-inset-y-2.5 ${separator}`;

const drawer = 'z-20 w-[min(304px,85vw)] border-line-strong bg-surface shadow-popover';

/**
 * Every panel is one instance that stays when it is closed and when the window becomes small, so
 * that nothing gets lost that somebody is typing or has open in it. Beside the views it lies over
 * a room of its own, in a small window over the views.
 */
function Desk() {
  useShortcuts();
  const { panels, panesOnly } = useUi(useShallow((s) => ({ panels: s.panels, panesOnly: s.panesOnly })));
  const over = useSmallWindow();
  const desk = useRef<HTMLDivElement>(null);
  const open = panesOnly ? { left: false, right: false, bottom: false } : panels;
  const beside = { left: open.left && !over, right: open.right && !over };
  const columns = [...(beside.left ? ['left'] : []), 'middle', ...(beside.right ? ['right'] : [])];
  const rows = ['views', ...(open.bottom ? ['bottom'] : [])];
  // Sizes that somebody chose are remembered, those of a small window apart
  const horizontal = useDefaultLayout({ id: 'np-desk', panelIds: columns, onlySaveAfterUserInteractions: true });
  const vertical = useDefaultLayout({ id: over ? 'np-desk-rows-small' : 'np-desk-rows', panelIds: rows, onlySaveAfterUserInteractions: true });
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-bg text-text">
      {!panesOnly && <TopBar />}
      {!panesOnly && <ToolBar />}
      <div ref={desk} className="relative min-h-0 flex-1">
        <Kept open={open.left}>
          <aside data-testid="left" aria-label="Anatomy panel" onFocus={(e) => enterPanel('left', e.target)} className={clsx('absolute inset-y-0 left-0', over ? `border-r ${drawer}` : 'w-[var(--left)]')}><AnatomyPanel /></aside>
        </Kept>
        <Group id="np-desk" orientation="horizontal" defaultLayout={horizontal.defaultLayout} onLayoutChanged={horizontal.onLayoutChanged} className="size-full">
          {beside.left && <Panel id="left" data-testid="left-room" defaultSize="272px" minSize="210px" maxSize="420px" groupResizeBehavior="preserve-pixel-size"><Room panel="left" desk={desk} /></Panel>}
          {beside.left && <Separator className={upright} />}
          <Panel id="middle" minSize="30%" className="relative">
            <Group id="np-desk-rows" orientation="vertical" defaultLayout={vertical.defaultLayout} onLayoutChanged={vertical.onLayoutChanged}>
              <Panel id="views" minSize="30%" className="relative"><main aria-label="Views" className="size-full"><Viewport /><BusyOverlay /></main></Panel>
              {open.bottom && <Separator className={level} />}
              {open.bottom && <Panel id="bottom" data-testid="bottom-room" defaultSize="176px" minSize="110px" maxSize="60%" groupResizeBehavior="preserve-pixel-size"><Room panel="bottom" desk={desk} /></Panel>}
            </Group>
            <Kept open={open.bottom}>
              <aside data-testid="bottom" aria-label="Timeline" onFocus={(e) => enterPanel('bottom', e.target)} className="absolute inset-x-0 bottom-0 h-[var(--bottom)]"><BottomPanel /></aside>
            </Kept>
          </Panel>
          {beside.right && <Separator className={upright} />}
          {beside.right && <Panel id="right" data-testid="right-room" defaultSize="304px" minSize="260px" maxSize="460px" groupResizeBehavior="preserve-pixel-size"><Room panel="right" desk={desk} /></Panel>}
        </Group>
        <Kept open={open.right}>
          <aside data-testid="right" aria-label="Properties panel" onFocus={(e) => enterPanel('right', e.target)} className={clsx('absolute inset-y-0 right-0', over ? `border-l ${drawer}` : 'w-[var(--right)]')}><Inspector /></aside>
        </Kept>
      </div>
      <StatusBar />
      <Dialogs />
    </div>
  );
}

/** The place that a panel takes beside the views. It tells the panel over it how large it is. */
function Room({ panel, desk }: { panel: PanelKey; desk: RefObject<HTMLElement | null> }) {
  const room = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([{ contentRect }]) => desk.current?.style.setProperty(`--${panel}`, `${panel === 'bottom' ? contentRect.height : contentRect.width}px`));
    observer.observe(room.current!);
    return () => observer.disconnect();
  }, [panel, desk]);
  return <div ref={room} className="size-full" />;
}

/** Long computations run in a worker; this says which one, without covering the view, and lets the user stop it. */
export function BusyOverlay() {
  const { label, stop } = useBusy(useShallow((s) => ({ label: s.label, stop: s.stop })));
  const lost = useGraphicsLost();
  if (lost) {
    return (
      <div className="absolute inset-0 z-10 flex items-center justify-center bg-overlay">
        <p className="rounded-lg border border-line-strong bg-raised px-4 py-3 text-sm">The graphics card was reset. The view returns in a moment; nothing is lost.</p>
      </div>
    );
  }
  if (!label) return null;
  return (
    <div className="absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-line-strong bg-raised px-3 py-1.5 text-[13px] shadow-popover">
      <span role="status" className="flex items-center gap-2"><Spinner size={14} /> {label}</span>
      {stop && <Button size="sm" className="-my-1 -mr-1.5" title="Stops the calculation. Nothing is changed." onClick={stop}>Stop</Button>}
    </div>
  );
}

function StatusBar() {
  const hint = useView((s) => s.hint);
  const panesOnly = useUi((s) => s.panesOnly);
  const { jobs, readOnly } = useCase(useShallow((s) => ({ jobs: s.jobs, readOnly: s.readOnly })));
  const running = jobs.find((j) => j.status === 'running' || j.status === 'queued');
  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 border-t border-line bg-surface px-3 text-xs text-dim">
      <span className="min-w-0 flex-1 truncate">{hint ?? (readOnly ? 'You can view this case. Changes you make here are not stored.' : '')}</span>
      <SaveNote />
      {panesOnly && <button type="button" className="shrink-0 font-medium text-accent hover:underline" onClick={() => useUi.setState({ panesOnly: false })}>Show all controls</button>}
      {running && <span className="num shrink-0 text-accent">{running.stage || 'Waiting'} {Math.round(running.progress * 100)}%</span>}
      {session().gpu.software && <span className="shrink-0 text-warn" title="The browser draws without a graphics card. Allow hardware acceleration for smooth 3D.">Software rendering</span>}
      <span className="shrink-0">Research and education only. Not for clinical decisions.</span>
    </footer>
  );
}
