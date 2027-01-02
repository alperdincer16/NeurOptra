'use client';
/** The panes in the middle of the workstation and the controls that sit on them. */
import clsx from 'clsx';
import { Box, Camera, Expand, Focus, Minimize2, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Group, Panel, Separator, useDefaultLayout } from 'react-resizable-panels';
import { useShallow } from 'zustand/react/shallow';
import type { PlanData, PlanStage } from '@/lib/api/types';
import { IconButton, Menu, Popover, Segmented, SelectField, Slider, type MenuItem } from '@/components/ui';
import { dot, type Vec3 } from '@/lib/vec';
import { setProjection, STANDARD_VIEWS, SURGICAL_VIEWS, type StandardView } from '../engine/camera';
import { TRANSFERS, type TransferKey } from '../engine/transfer';
import { gridOf, sliceRange, slideByKey, toSlice } from '../engine/volume';
import { useCase } from '../state/case';
import { usePlan, useStage } from '../state/plan';
import { readAsOpened } from '../state/show-plan';
import { isOtherActive, setView, SLICE_KINDS, sliceAxes, toggleSingle, useView, view, type PaneKind, type SliceKind } from '../state/view';
import { ScenePane } from './scene-pane';
import { compareSeries, countingDirection, SlicePane } from './slice-pane';

const TITLES: Record<PaneKind, string> = { axial: 'Axial', coronal: 'Coronal', sagittal: 'Sagittal', '3d': '3D' };

export function Viewport() {
  const { layout, focused, focusedOther, comparePlane } = useView(useShallow((s) => ({ layout: s.layout, focused: s.focused, focusedOther: s.focusedOther, comparePlane: s.comparePlane })));
  switch (layout) {
    case 'quad':
      return (
        <Split id="quad" direction="vertical" parts={[
          <Split key="a" id="quad-top" direction="horizontal" parts={[<SliceView key="axial" kind="axial" />, <SceneView key="3d" />]} />,
          <Split key="b" id="quad-bottom" direction="horizontal" parts={[<SliceView key="coronal" kind="coronal" />, <SliceView key="sagittal" kind="sagittal" />]} />,
        ]} />
      );
    case 'main3d':
      return (
        <Split id="main3d" direction="horizontal" sizes={['70%', '30%']} parts={[
          <SceneView key="3d" />,
          <Split key="side" id="main3d-side" direction="vertical" parts={SLICE_KINDS.map((kind) => <SliceView key={kind} kind={kind} />)} />,
        ]} />
      );
    case 'slices':
      return <Split id="slices" direction="horizontal" parts={SLICE_KINDS.map((kind) => <SliceView key={kind} kind={kind} />)} />;
    case 'images':
      return <Split id="images" direction="horizontal" parts={[<SliceView key="a" kind={comparePlane} />, <SliceView key="b" kind={comparePlane} compare />]} />;
    case 'stages':
      return <CompareStages />;
    case 'single':
      if (focused === '3d') return focusedOther ? <CompareStages alone /> : <SceneView />;
      return <SliceView key={focused} kind={focused} compare={focusedOther} />;
  }
}

function Split({ id, direction, parts, sizes }: { id: string; direction: 'horizontal' | 'vertical'; parts: ReactNode[]; sizes?: string[] }) {
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id: `np-view-${id}` });
  return (
    <Group id={id} orientation={direction} defaultLayout={defaultLayout} onLayoutChanged={onLayoutChanged} className="size-full">
      {parts.flatMap((part, i) => [
        ...(i ? [<Separator key={`s${i}`} className={clsx('bg-line transition-colors hover:bg-accent data-[separator=active]:bg-accent', direction === 'horizontal' ? 'w-[3px]' : 'h-[3px]')} />] : []),
        <Panel key={i} id={`${id}-${i}`} minSize="12%" defaultSize={sizes?.[i]} className="relative">{part}</Panel>,
      ])}
    </Group>
  );
}

/** `other`: the pane with the second series or the step to compare with, of two that are of the same kind */
function PaneFrame({ kind, other, children, controls }: { kind: PaneKind; other: boolean; children: ReactNode; controls: ReactNode }) {
  const active = useView((s) => s.activePane === kind && isOtherActive(s) === other);
  const single = useView((s) => s.layout === 'single');
  const canExpand = useView((s) => s.layout === 'quad' || s.layout === 'main3d' || s.layout === 'slices' || s.layout === 'single');
  const enter = () => !active && setView({ activePane: kind, activeOther: other });
  return (
    <section aria-label={`${TITLES[kind]} view`} onPointerEnter={enter} onFocus={enter} className={clsx('group/pane relative size-full overflow-hidden bg-black', active && !single && 'shadow-[inset_0_0_0_1px_var(--accent)]')}>
      {children}
      <div className="absolute right-2 top-7 flex flex-col gap-0.5 rounded-md bg-[#0a101bcc] p-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/pane:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100 [&_button]:text-[#c5d0e0] [&_button:hover]:text-white">
        {canExpand && (
          <IconButton
            size="sm"
            tooltipSide="left"
            label={single ? 'Back to all panes' : 'Enlarge this pane'}
            shortcut="Z"
            onClick={() => toggleSingle(kind, other)}
          >
            {single ? <Minimize2 size={14} /> : <Expand size={14} />}
          </IconButton>
        )}
        {controls}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------- slices

export function SliceView({ kind, compare = false }: { kind: SliceKind; compare?: boolean }) {
  const attach = useCallback((element: HTMLDivElement) => {
    const pane = new SlicePane(element, kind, compare);
    return () => pane.dispose();
  }, [kind, compare]);
  return (
    <PaneFrame kind={kind} other={compare} controls={<SliceControls kind={kind} />}>
      <div ref={attach} className="absolute inset-0" />
      <SliceScroller kind={kind} compare={compare} />
    </PaneFrame>
  );
}

function SliceControls({ kind }: { kind: SliceKind }) {
  const layout = useView((s) => s.layout);
  return (
    <>
      <IconButton size="sm" tooltipSide="left" label="Fit image to pane" description="Resets zoom and position of this slice." onClick={() => setView({ slices: { ...view().slices, [kind]: { center: null, mmPerPixel: null } } })}>
        <Focus size={14} />
      </IconButton>
      {layout === 'images' && <ComparePlaneMenu />}
    </>
  );
}
function ComparePlaneMenu() {
  const plane = useView((s) => s.comparePlane);
  return (
    <Menu
      align="end"
      trigger={<button type="button" aria-label="Choose plane" className="inline-flex size-6 items-center justify-center rounded-md"><SlidersHorizontal size={14} /></button>}
      items={SLICE_KINDS.map((kind): MenuItem => ({ label: TITLES[kind], checked: plane === kind, onSelect: () => setView({ comparePlane: kind }) }))}
    />
  );
}

/** Slice position as a slider along the right edge; the wheel and arrow keys do the same. It runs through the slices of the series in its pane. */
function SliceScroller({ kind, compare }: { kind: SliceKind; compare: boolean }) {
  const { cursor, axes, neurological, seriesId, compareSeriesId } = useView(
    useShallow((s) => ({ cursor: s.cursor, axes: s.axes, neurological: s.neurological, seriesId: s.seriesId, compareSeriesId: s.compareSeriesId })),
  );
  const series = useCase((s) => (compare ? compareSeries({ seriesId, compareSeriesId }, s.series) : s.series.find((x) => x.id === seriesId)));
  const range = useMemo(() => {
    if (!series) return null;
    const grid = gridOf(series);
    const direction = countingDirection(sliceAxes(kind, { axes, neurological }).normal);
    return { grid, direction, ...sliceRange(grid, direction) };
  }, [series, kind, axes, neurological]);
  if (!range) return null;
  const position = dot(cursor, range.direction);
  const go = (to: Vec3) => setView({ cursor: to, activePane: kind });
  return (
    <input
      type="range"
      aria-label={`${TITLES[kind]} slice position in millimeters`}
      min={range.min}
      max={range.max}
      step={range.step}
      value={Math.min(range.max, Math.max(range.min, position))}
      aria-valuetext={(Math.abs(position) < 0.05 ? 0 : position).toFixed(1)}
      onChange={(event) => go(toSlice(range.grid, view().cursor, range.direction, Number(event.target.value)))}
      onKeyDown={(event) => {
        const next = event.ctrlKey || event.metaKey || event.altKey ? null : slideByKey(range.grid, view().cursor, range.direction, event.key);
        if (!next) return;
        event.preventDefault();
        go(next);
      }}
      className="slice-scroller absolute bottom-8 right-0 top-36 w-4 cursor-ns-resize opacity-0 transition-opacity focus-visible:opacity-100 group-hover/pane:opacity-80 pointer-coarse:opacity-80"
    />
  );
}

// ----------------------------------------------------------------------- 3D

export function SceneView({ source = null }: { source?: { label: string; stage: PlanStage } | null }) {
  const [pane, setPane] = useState<ScenePane | null>(null);
  const attach = useCallback((element: HTMLDivElement) => {
    const created = new ScenePane(element);
    setPane(created);
    return () => {
      created.dispose();
      setPane(null);
    };
  }, []);
  useEffect(() => pane?.setSource(source), [pane, source]);
  return (
    <PaneFrame kind="3d" other={source !== null} controls={pane && <SceneControls pane={pane} />}>
      <div ref={attach} className="absolute inset-0" />
    </PaneFrame>
  );
}

function SceneControls({ pane }: { pane: ScenePane }) {
  const region = useCase((s) => s.case?.region ?? null);
  const orthographic = useView((s) => s.camera?.orthographic ?? false);
  const { volume, planesIn3d } = useView(useShallow((s) => ({ volume: s.volume, planesIn3d: s.planesIn3d })));
  const spinal = region?.startsWith('spine') ?? false;
  const look = (from: Vec3, up: Vec3) => pane.frame(undefined, { from, up });
  const surgical = SURGICAL_VIEWS.filter((v) => (v.region === 'spinal') === spinal);
  const items: MenuItem[] = [
    { kind: 'label', label: 'Anatomical views' },
    ...(Object.keys(STANDARD_VIEWS) as StandardView[]).map((name): MenuItem => ({ label: STANDARD_VIEWS[name].label, shortcut: STANDARD_VIEWS[name].shortcut, onSelect: () => look(STANDARD_VIEWS[name].from, STANDARD_VIEWS[name].up) })),
    { kind: 'separator' },
    { kind: 'label', label: 'Surgical approaches' },
    ...surgical.flatMap((v): MenuItem[] =>
      v.sided
        ? (['right', 'left'] as const).map((side) => {
            const m = side === 'left' ? -1 : 1;
            return { label: `${v.label}, ${side}`, onSelect: () => look([v.from[0] * m, v.from[1], v.from[2]], [v.up[0] * m, v.up[1], v.up[2]]) };
          })
        : [{ label: v.label, onSelect: () => look(v.from, v.up) }],
    ),
    { kind: 'separator' },
    { label: 'Show everything', shortcut: 'F', onSelect: () => pane.frame() },
    { label: 'Parallel projection', shortcut: 'P', checked: orthographic, onSelect: () => pane.move(setProjection(pane.camera(), !orthographic)) },
  ];
  return (
    <>
      <Menu side="left" trigger={<button type="button" aria-label="Views" title="Views" className="inline-flex size-6 items-center justify-center rounded-md hover:bg-raised"><Camera size={14} /></button>} items={items} />
      <Popover
        side="left"
        className="w-64"
        trigger={<button type="button" aria-label="Image in 3D" title="Image in 3D" className={clsx('inline-flex size-6 items-center justify-center rounded-md hover:bg-raised', (volume.enabled || Object.values(planesIn3d).some(Boolean)) && '!text-accent')}><Box size={14} /></button>}
      >
        <ImageIn3d />
      </Popover>
    </>
  );
}

/** Volume rendering and image planes in the 3D view. */
export function ImageIn3d() {
  const { volume, planesIn3d, imageOnCuts } = useView(useShallow((s) => ({ volume: s.volume, planesIn3d: s.planesIn3d, imageOnCuts: s.imageOnCuts })));
  return (
    <div className="space-y-3 text-[13px]">
      <div>
        <p className="mb-1 font-medium">Slices in 3D</p>
        <div className="flex gap-1">
          {SLICE_KINDS.map((kind) => (
            <button key={kind} type="button" aria-pressed={planesIn3d[kind]} onClick={() => setView({ planesIn3d: { ...planesIn3d, [kind]: !planesIn3d[kind] } })} className={clsx('h-7 flex-1 rounded-md border text-xs', planesIn3d[kind] ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong text-dim hover:text-text')}>
              {TITLES[kind]}
            </button>
          ))}
        </div>
      </div>
      <label className="flex cursor-pointer items-center justify-between">
        <span>Image on cut surfaces</span>
        <input type="checkbox" checked={imageOnCuts} onChange={(e) => setView({ imageOnCuts: e.target.checked })} className="accent-[var(--accent)]" />
      </label>
      <div className="border-t border-line pt-3">
        <Segmented
          ariaLabel="Rendering"
          size="sm"
          className="flex w-full"
          value={volume.enabled ? 'volume' : 'surface'}
          onChange={(value) => setView({ volume: { ...volume, enabled: value === 'volume' } })}
          options={[{ value: 'surface', label: 'Surfaces' }, { value: 'volume', label: 'Volume rendering' }]}
        />
        {volume.enabled && (
          <div className="mt-3 space-y-3">
            <SelectField small ariaLabel="Tissue preset" value={volume.transfer} onChange={(transfer) => setView({ volume: { ...volume, transfer: transfer as TransferKey } })} options={[{ value: 'auto', label: 'Automatic' }, ...Object.entries(TRANSFERS).map(([value, t]) => ({ value, label: t.label, description: t.description }))]} />
            <Slider label="Density" min={0.1} max={3} step={0.05} value={volume.density} onChange={(density) => setView({ volume: { ...volume, density } })} format={(v) => `${Math.round(v * 100)}%`} />
            <p className="text-dim">Drawn directly from the image, together with the visible surfaces. Hide surfaces that cover it.</p>
          </div>
        )}
      </div>
    </div>
  );
}

// -------------------------------------------------------------- comparisons

/** Two steps side by side, or `alone` the one to compare with */
function CompareStages({ alone = false }: { alone?: boolean }) {
  const stage = useStage();
  const reference = useView((s) => s.compareStage);
  const meta = usePlan((s) => s.meta);
  const stages = usePlan((s) => s.document.data.stages);
  const plans = useCase((s) => s.plans);
  const [other, setOther] = useState<{ planId: string; data: PlanData | null; error: boolean } | null>(null);
  const otherId = reference?.planId && reference.planId !== meta.id ? reference.planId : null;
  const caseId = useCase((s) => s.case?.id);
  useEffect(() => {
    if (!otherId || !caseId) return;
    let live = true;
    readAsOpened({ id: otherId, case_id: caseId }).then(
      ({ data }) => live && setOther({ planId: otherId, data, error: false }),
      () => live && setOther({ planId: otherId, data: null, error: true }),
    );
    return () => {
      live = false;
    };
  }, [otherId, caseId]);
  const pool = otherId ? (other?.planId === otherId ? (other.data?.stages ?? []) : []) : stages;
  const chosen = pool.find((s) => s.id === reference?.stageId) ?? (otherId ? pool.at(-1) : pool[Math.max(0, stages.indexOf(stage) - 1)]);
  const planName = otherId ? (plans.find((p) => p.id === otherId)?.name ?? 'Plan') : null;
  const source = useMemo(() => (chosen ? { label: planName ? `${planName}: ${chosen.name}` : chosen.name, stage: chosen } : null), [chosen, planName]);
  return (
    <Split id={alone ? 'stage' : 'stages'} direction="horizontal" parts={[
      <div key="a" className="flex size-full flex-col">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line bg-surface px-2">
          <SelectField small ariaLabel="Plan to compare" className="w-40" value={otherId ?? 'current'} onChange={(id) => setView({ compareStage: { planId: id === 'current' ? null : id, stageId: '' } })} options={[{ value: 'current', label: 'This plan' }, ...plans.filter((p) => p.id !== meta.id).map((p) => ({ value: p.id, label: p.name }))]} />
          <SelectField small ariaLabel="Step to compare" className="min-w-0 flex-1" value={chosen?.id ?? null} onChange={(stageId) => setView({ compareStage: { planId: otherId, stageId } })} options={pool.map((s, i) => ({ value: s.id, label: `${i + 1}. ${s.name}` }))} />
          {other?.error && <span className="text-[13px] text-danger">Could not load this plan</span>}
        </div>
        <div className="relative min-h-0 flex-1">{source && <SceneView source={source} />}</div>
      </div>,
      <div key="b" className="flex size-full flex-col">
        <div className="flex h-9 shrink-0 items-center border-b border-line bg-surface px-3 text-[13px]"><span className="text-dim">Active step:&nbsp;</span><span className="font-medium">{stage.name}</span></div>
        <div className="relative min-h-0 flex-1"><SceneView /></div>
      </div>,
    ].slice(0, alone ? 1 : 2)} />
  );
}
