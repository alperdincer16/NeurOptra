/** How well a screw stays within the bone, measured on the surface of its shaft. */
import * as THREE from 'three';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { add, along, cross, dist, normalize, perpendicular, scale, sub } from '@/lib/vec';
import { bvhOf } from '@/workstation/engine/mesh-prep';
import { solidIntervals } from './chart';

export interface ScrewFit {
  /** Share of the shaft's surface within bone. The first stretch, as long as the screw is thick, does not count: the surface there is uneven */
  inBone: number;
  /** Largest distance from the shaft's surface back to the bone; 0 if it does not leave it */
  breachMm: number;
  /** Where along the axis that is, and in which direction. Along the axis itself if the shaft has left the bone from there to the tip */
  atMm: number;
  direction: Vec3 | null;
  /** The shaft is nowhere completely surrounded by bone */
  loose: boolean;
}

const AROUND = 24;
const STEP_MM = 0.5;
/** Neighboring structures of one vertebra do not touch exactly. */
const TOLERANCE_MM = 0.3;

export function screwFit(bones: MeshData[], entry: Vec3, tip: Vec3, radiusMm: number): ScrewFit {
  const axis = normalize(sub(tip, entry));
  const u = perpendicular(axis);
  const v = cross(axis, u);
  const stations = Math.max(2, Math.round(dist(entry, tip) / STEP_MM));
  const step = dist(entry, tip) / stations;
  /** Which points of a line parallel to the axis lie in bone */
  const track = (origin: Vec3): Uint8Array => {
    const inside = new Uint8Array(stations + 1);
    for (const bone of bones) for (const [from, to] of solidIntervals(bone, origin, axis)) for (let s = Math.max(0, Math.ceil(from / step - 1e-6)); s <= Math.min(stations, to / step); s++) inside[s] = 1;
    return inside;
  };
  const lines = Array.from({ length: AROUND }, (_, i) => {
    const angle = (i / AROUND) * Math.PI * 2;
    const direction = add(scale(u, Math.cos(angle)), scale(v, Math.sin(angle)));
    const origin = along(entry, direction, radiusMm);
    return { direction, origin, inside: track(origin) };
  });
  const count = Array.from({ length: stations + 1 }, (_, s) => lines.reduce((sum, line) => sum + line.inside[s], 0));
  const start = Math.min(stations, Math.max(0, track(entry).indexOf(1)) + Math.round((radiusMm * 2) / step));
  const fit: ScrewFit = { inBone: count.slice(start).reduce((a, b) => a + b, 0) / (AROUND * (stations + 1 - start)), breachMm: 0, atMm: 0, direction: null, loose: !count.includes(AROUND) };
  // From here to the tip nothing of the shaft is in bone: it has left the bone through the far side.
  let out = stations + 1;
  while (out > start && count[out - 1] === 0) out--;
  const point = new THREE.Vector3();
  for (let s = start; s <= stations; s++) {
    if (count[s] === AROUND) continue;
    for (const { direction, origin, inside } of lines) {
      if (inside[s]) continue;
      point.set(...along(origin, axis, s * step));
      const away = Math.min(...bones.map((bone) => bvhOf(bone).closestPointToPoint(point)?.distance ?? Infinity));
      if (away > Math.max(fit.breachMm, TOLERANCE_MM) && away < Infinity) Object.assign(fit, { breachMm: away, atMm: s * step, direction: s >= out ? axis : direction });
    }
  }
  return fit;
}

/** Of a breach of the pedicle, after Gertzbein and Robbins. */
export const breachGrade = (mm: number): string => (mm <= 0 ? 'A' : mm < 2 ? 'B' : mm < 4 ? 'C' : mm < 6 ? 'D' : 'E');
