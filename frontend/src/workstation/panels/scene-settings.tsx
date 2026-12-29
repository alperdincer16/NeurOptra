'use client';
/** How images and the scene are shown: window, fusion, slabs, outlines, clip planes, images in 3D, light and units. */
import clsx from 'clsx';
import { ArrowLeftRight, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, IconButton, Menu, NumberField, revealSection, Section, SelectField, Segmented, Slider, Switch } from '@/components/ui';
import type { ClipPlane, Series } from '@/lib/api/types';
import { formatMm } from '@/lib/format';
import { seriesName } from '@/lib/series';
import { LUTS, lutGradient, type LutKey } from '../engine/luts';
import { BRIGHTNESS, lightOf } from '../engine/shading';
import type { SlabMode } from '../engine/slice-renderer';
import { useImages } from '../hooks';
import '../state/appearance';
import { findMesh, findSeries, useCase } from '../state/case';
import { addClip, changeClip, CLIP_LIMIT, clipRange, flipClip, removeClip } from '../state/clips';
import { describeFrame, windowOfValues } from '../state/frames';
import { useStage } from '../state/plan';
import { fittedWindow, frameOf, isOblique, releaseWindow, setFrame, setView, setWindow, straightenSlices, useView, windowOf } from '../state/view';
import { windowPresets } from '../state/windows';
import { compareSeries } from '../views/slice-pane';
import { ImageIn3d } from '../views/viewport';
import { Note, Pair } from './tool-settings';

const LutLabel = ({ lut }: { lut: (typeof LUTS)[number] }) => <span className="flex items-center gap-2"><span className="h-2.5 w-10 rounded-sm border border-line" style={{ background: lutGradient(lut.key) }} />{lut.label}</span>;
const LUT_OPTIONS = LUTS.map((lut) => ({ value: lut.key, label: <LutLabel lut={lut} /> }));

/** Chooses the volume of a series with several. A volume is fetched where the slider rests, not for every one it passes. */
function VolumeSlider({ series }: { series: Series }) {
  const chosen = useView(() => frameOf(series));
  const [passing, setPassing] = useState<number | null>(null);
  useEffect(() => {
    if (passing === null) return;
    const timer = setTimeout(() => {
      setFrame(series, passing);
      setPassing(null);
    }, 150);
    return () => clearTimeout(timer);
  }, [passing, series]);
  if (series.frames < 2) return null;
  return <Slider label="Volume" value={(passing ?? chosen) + 1} min={1} max={series.frames} format={(n) => describeFrame(series, n - 1)} onChange={(n) => setPassing(n - 1)} />;
}

export function ImageSettings() {
  const v = useView(useShallow((s) => ({ seriesId: s.seriesId, frames: s.frames, frameWindows: s.frameWindows, windows: s.windows, luts: s.luts, fusion: s.fusion, slab: s.slab, masks: s.masks, contours: s.contours, axes: s.axes, neurological: s.neurological, smooth: s.smooth, layout: s.layout, compareSeriesId: s.compareSeriesId })));
  const all = useCase((s) => s.series);
  const series = findSeries(v.seriesId);
  const overlay = findSeries(v.fusion.seriesId);
  const second = compareSeries(v, all);
  const images = useImages();
  if (!series) return null;
  const window = windowOf(series);
  // A diffusion-weighted volume opens with its own window. For the volumes of other series somebody has to ask, so that they stay comparable.
  const opened = fittedWindow(series);
  const shown = series.frames > 1 ? images.peek(series.id, frameOf(series)) : null;
  const fitted = opened ?? (shown ? windowOfValues(shown.volume.data) : null);
  const presets = [...(fitted ? [{ key: 'fitted', label: 'This volume', description: 'Fitted to the brightness of the volume shown', window: fitted }] : []), ...windowPresets(series)];
  const chosen = presets.find((p) => p.window.center === window.center && p.window.width === window.width)?.key ?? null;
  const digits = window.width < 5 ? 2 : 0;
  return (
    <Section title="Images on the slices" id="ws-display">
      <div className="space-y-3">
        <VolumeSlider series={series} />
        <SelectField small ariaLabel="Window" placeholder="Custom window" value={chosen} onChange={(key) => (key === 'fitted' && opened ? releaseWindow(series.id) : setWindow(series.id, presets.find((p) => p.key === key)!.window))} options={presets.map((p) => ({ value: p.key, label: p.label, description: p.description }))} />
        <div className="grid grid-cols-2 gap-2">
          <NumberField label={<span className="text-xs font-normal text-dim">Center</span>} value={window.center} step={window.width / 40} decimals={digits} unit={series.unit === 'HU' ? 'HU' : undefined} onChange={(center) => setWindow(series.id, { ...window, center })} />
          <NumberField label={<span className="text-xs font-normal text-dim">Width</span>} value={window.width} min={1e-6} step={window.width / 20} decimals={digits} unit={series.unit === 'HU' ? 'HU' : undefined} onChange={(width) => setWindow(series.id, { ...window, width })} />
        </div>
        <SelectField small ariaLabel="Colors of the main image" value={v.luts[series.id] ?? 'gray'} onChange={(lut) => setView({ luts: { ...v.luts, [series.id]: lut as LutKey } })} options={LUT_OPTIONS} />

        {all.length > 1 && (
          <div className="space-y-2.5 border-t border-line pt-3">
            <SelectField small label={<span className="font-normal text-dim">Overlay</span>} value={overlay?.id ?? 'none'} onChange={(id) => setView({ fusion: { ...v.fusion, seriesId: id === 'none' ? null : id } })} options={[{ value: 'none', label: 'None' }, ...all.filter((s) => s.id !== series.id).map((s) => ({ value: s.id, label: seriesName(s), description: s.description }))]} />
            {overlay && (
              <>
                <VolumeSlider series={overlay} />
                <Slider label="Overlay opacity" value={v.fusion.opacity} min={0} max={1} step={0.02} format={(x) => `${Math.round(x * 100)}%`} onChange={(opacity) => setView({ fusion: { ...v.fusion, opacity } })} />
                <SelectField small ariaLabel="Overlay colors" value={v.fusion.lut} onChange={(lut) => setView({ fusion: { ...v.fusion, lut: lut as LutKey } })} options={LUT_OPTIONS} />
                <Switch label="Hide low values" checked={v.fusion.threshold !== null} onChange={(on) => setView({ fusion: { ...v.fusion, threshold: on ? overlay.intensity.p50 : null } })} />
                {v.fusion.threshold !== null && <Slider label="Shown from" value={v.fusion.threshold} min={overlay.intensity.min} max={overlay.intensity.max} step={(overlay.intensity.max - overlay.intensity.min) / 200} format={(x) => (Math.abs(x) < 10 ? x.toFixed(2) : String(Math.round(x)))} onChange={(threshold) => setView({ fusion: { ...v.fusion, threshold } })} />}
                {!overlay.registration_id && !series.registration_id && <Note>These series were not registered to each other here. They are aligned by their own coordinates.</Note>}
              </>
            )}
            {v.layout === 'images' && <SelectField small label={<span className="font-normal text-dim">Second pane</span>} value={second?.id} onChange={(compareSeriesId) => setView({ compareSeriesId })} options={all.map((s) => ({ value: s.id, label: seriesName(s), description: s.description }))} />}
            {v.layout === 'images' && second && second.id !== series.id && second.id !== overlay?.id && <VolumeSlider series={second} />}
          </div>
        )}

        <div className="space-y-2.5 border-t border-line pt-3">
          <SelectField small label={<span className="font-normal text-dim">Slab</span>} value={v.slab.mode} onChange={(mode) => setView({ slab: { ...v.slab, mode: mode as SlabMode } })} options={[
            { value: 'none', label: 'Single slice' }, { value: 'mip', label: 'Maximum (MIP)', description: 'Vessels, bone' }, { value: 'minip', label: 'Minimum (MinIP)', description: 'Air, dark vessels on SWI' }, { value: 'mean', label: 'Average', description: 'Less noise' },
          ]} />
          {v.slab.mode !== 'none' && <Slider label="Thickness" value={v.slab.thicknessMm} min={1} max={60} step={1} format={(x) => `${x} mm`} onChange={(thicknessMm) => setView({ slab: { ...v.slab, thicknessMm } })} />}
          <Pair label="Outlines of surfaces" tip="Draws the 3D surfaces of this step on the images, to check them against the original."><Segmented size="sm" ariaLabel="Outlines of surfaces" value={v.contours} onChange={(contours) => setView({ contours })} options={[{ value: 'off', label: 'Off' }, { value: 'selected', label: 'Selected' }, { value: 'all', label: 'All' }]} /></Pair>
          <Slider label="Mask fill" value={v.masks.fill} min={0} max={1} step={0.02} format={(x) => `${Math.round(x * 100)}%`} onChange={(fill) => setView({ masks: { ...v.masks, fill } })} />
          <Pair label="Patient’s right" tip="Radiological: on the left of the screen. Neurological: on the right."><Segmented size="sm" ariaLabel="Side of the patient’s right" value={v.neurological ? 'right' : 'left'} onChange={(side) => setView({ neurological: side === 'right' })} options={[{ value: 'left', label: 'On the left' }, { value: 'right', label: 'On the right' }]} /></Pair>
          <Switch label="Smooth between voxels" checked={v.smooth} onChange={(smooth) => setView({ smooth })} />
          {isOblique(v.axes) && <Button size="sm" onClick={straightenSlices}>Straighten oblique slices</Button>}
        </div>
      </div>
    </Section>
  );
}

export function ClipSection() {
  const { clips } = useStage();
  const full = clips.length >= CLIP_LIMIT;
  const add = (kind: Parameters<typeof addClip>[0]) => {
    addClip(kind);
    revealSection('ws-clips');
  };
  return (
    <Section title="Clip planes" id="ws-clips" defaultOpen={clips.length > 0} actions={
      <Menu align="end" trigger={<Button size="sm" variant="ghost" icon={<Plus size={14} />} disabled={full}>Add</Button>} items={[
        { kind: 'label', label: 'Through the crosshair' },
        { label: 'Axial', onSelect: () => add('axial') }, { label: 'Coronal', onSelect: () => add('coronal') }, { label: 'Sagittal', onSelect: () => add('sagittal') }, { label: 'Facing the 3D view', onSelect: () => add('view') },
      ]} />
    }>
      {clips.length ? <div className="space-y-3">{clips.map((clip) => <ClipRow key={clip.id} clip={clip} />)}</div> : <Note>Cut the scene open along a plane to look inside. The cut faces show the image. Nothing is removed from the structures.</Note>}
    </Section>
  );
}
function ClipRow({ clip }: { clip: ClipPlane }) {
  const selected = useView((s) => s.selectedMesh);
  const { objects } = useStage();
  const [low, high] = clipRange(clip);
  const name = selected ? findMesh(selected)?.name : null;
  const scope = !clip.scope ? 'all' : selected && clip.scope.length === 1 && clip.scope[0] === selected ? 'only' : selected && !clip.scope.includes(selected) && clip.scope.length === objects.length - 1 ? 'except' : 'custom';
  return (
    <div className={clsx('rounded-md border border-line p-2', !clip.enabled && 'opacity-60')}>
      <div className="flex items-center gap-1">
        <input type="checkbox" aria-label={`${clip.name} on`} checked={clip.enabled} onChange={(e) => changeClip(clip.id, { enabled: e.target.checked }, 'Clip plane on or off')} className="accent-[var(--accent)]" />
        <span className="ml-1 min-w-0 flex-1 truncate text-[13px]">{clip.name}</span>
        <IconButton size="sm" label="Other side" description="Hides the part behind the plane instead." onClick={() => flipClip(clip)}><ArrowLeftRight size={13} /></IconButton>
        <IconButton size="sm" label="Remove plane" onClick={() => removeClip(clip.id)}><Trash2 size={13} /></IconButton>
      </div>
      <Slider hideLabel label={`Position of ${clip.name}`} min={low} max={high} step={0.5} value={Math.min(high, Math.max(low, -clip.constant))} format={formatMm} onChange={(at) => changeClip(clip.id, { constant: -at })} />
      <SelectField small className="mt-1.5" ariaLabel="Cuts" value={scope} onChange={(v) => changeClip(clip.id, { scope: v === 'all' ? null : v === 'only' ? [selected!] : objects.map((o) => o.mesh_id).filter((id) => id !== selected) }, 'Change what is clipped')} options={[
        { value: 'all', label: 'Cuts all structures' }, ...(name ? [{ value: 'only', label: `Only ${name}` }, { value: 'except', label: `All but ${name}` }] : []), ...(scope === 'custom' ? [{ value: 'custom', label: `Cuts ${clip.scope?.length} structures`, disabled: true }] : []),
      ]} />
    </div>
  );
}

/** The light on the surfaces in 3D. It changes the picture only. */
function LightSettings() {
  const brightness = useView((s) => lightOf(s.light).brightness);
  const from = useView((s) => lightOf(s.light).from);
  const volume = useView((s) => s.volume.enabled);
  return (
    <div className="space-y-2.5">
      <Slider label="Brightness" value={brightness} min={BRIGHTNESS.min} max={BRIGHTNESS.max} step={0.05} format={(x) => `${Math.round(x * 100)}%`} onChange={(next) => setView({ light: { brightness: next, from } })} />
      <Pair label="Light from" tip="The camera: the light moves with the view, so what faces you is lit. Above: it stays over the patient’s head when the view turns, which shows the relief.">
        <Segmented size="sm" ariaLabel="Light from" value={from} onChange={(next) => setView({ light: { brightness, from: next } })} options={[{ value: 'camera', label: 'The camera' }, { value: 'above', label: 'Above' }]} />
      </Pair>
      {volume && <Note>Volume rendering has its own light.</Note>}
    </div>
  );
}
/** Text over the 3D view */
function LabelSettings() {
  const labels = useView((s) => s.labels);
  const names = useView((s) => s.names);
  return (
    <div className="space-y-2.5">
      <Switch label="Labels in 3D" checked={labels} onChange={(on) => setView({ labels: on })} />
      <Pair label="Names of structures" tip="Selected: names the selected structure and the one under the pointer. All: names every structure in view, also in exported pictures. Reports and videos show none.">
        <Segmented size="sm" ariaLabel="Names of structures" value={names} onChange={(next) => setView({ names: next, labels: labels || next !== 'off' })} options={[{ value: 'off', label: 'Off' }, { value: 'selected', label: 'Selected' }, { value: 'all', label: 'All' }]} />
      </Pair>
    </div>
  );
}
/** 1 mL is exactly 1 cm³: only the unit that is written changes. */
function UnitSettings() {
  const unit = useView((s) => (s.volumeUnit === 'cm³' ? 'cm³' : 'mL'));
  return (
    <Pair label="Volumes" tip="The number is the same: 1 mL is exactly 1 cm³. Reports and exported tables are always in mL.">
      <Segmented size="sm" ariaLabel="Unit of volumes" value={unit} onChange={(volumeUnit) => setView({ volumeUnit })} options={[{ value: 'mL', label: 'mL' }, { value: 'cm³', label: 'cm³' }]} />
    </Pair>
  );
}

/** The last sections of the panel: the image in 3D, labels and light there, and the unit of volumes. */
export const Images3dSection = () => (
  <>
    <Section title="Image in 3D" id="ws-image3d" defaultOpen={false}><ImageIn3d /></Section>
    <Section title="Labels" id="ws-labels" defaultOpen={false}><LabelSettings /></Section>
    <Section title="Light" id="ws-light" defaultOpen={false}><LightSettings /></Section>
    <Section title="Units" id="ws-units" defaultOpen={false}><UnitSettings /></Section>
  </>
);
