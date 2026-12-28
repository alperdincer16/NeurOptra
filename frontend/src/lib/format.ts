/** Display formatting. Internal values are always mm, mm² and mm³. */
import type { MeasurementUnit } from './api/types';

/** In steps of 1,024, because the server counts its limits that way and calls the result GB as well. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1023.5 && unit < units.length - 1);
  return `${value < 9.95 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const dateTimeFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
export const formatDate = (iso: string): string => dateFormat.format(new Date(iso));
export const formatDateTime = (iso: string): string => dateTimeFormat.format(new Date(iso));

export function formatRelative(iso: string, now = Date.now()): string {
  const seconds = Math.round((now - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  return formatDate(iso);
}

/** Decimals that reflect what the imaging can support, not what a float can hold. */
export function formatMeasure(value: number, unit: MeasurementUnit): string {
  if (!Number.isFinite(value)) return '–';
  switch (unit) {
    case 'mm': return `${value.toFixed(1)} mm`;
    case '°': return `${value.toFixed(1)}°`;
    case 'cm²': return `${value.toFixed(value < 10 ? 2 : 1)} cm²`;
    case 'mL': return `${value.toFixed(value < 10 ? 2 : 1)} mL`;
    case '%': return `${value.toFixed(1)}%`;
    case 'HU': return `${Math.round(value)} HU`;
  }
}
export const formatMm = (mm: number): string => formatMeasure(mm, 'mm');
export const formatVolume = (mm3: number | null): string => (mm3 === null ? 'open surface' : formatMeasure(mm3 / 1000, 'mL'));
export const formatArea = (mm2: number): string => formatMeasure(mm2 / 100, 'cm²');
export const formatCount = (n: number): string => n.toLocaleString('en-GB');
export const formatPercent = (fraction: number): string => `${Math.round(fraction * 100)}%`;

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}
