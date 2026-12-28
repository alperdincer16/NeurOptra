/**
 * Outlines of common incisions and openings, in millimetres on a flat map: x towards the front of
 * the patient, y towards the top. They are starting points to adjust, not recommendations.
 */
import type { Point2 } from './chart';

export interface OutlinePreset {
  key: string;
  label: string;
  description: string;
  /** Where to click */
  place: string;
  region: 'cranial' | 'spinal' | 'any';
  /** Size the shape is drawn with; other sizes scale it */
  sizeMm: number;
  points: Point2[];
  /** Way back along the base of the flap, when a straight line does not give it */
  closing?: Point2[];
  /** Seen from above, x towards the front and y towards the left */
  fromAbove?: boolean;
  /** The incision is meant to be opened, not turned into a flap */
  slit?: boolean;
}

const arc = (radius: number, from: number, to: number, count: number): Point2[] =>
  Array.from({ length: count }, (_, i) => {
    const a = ((from + ((to - from) * i) / (count - 1)) * Math.PI) / 180;
    return [Math.cos(a) * radius, Math.sin(a) * radius];
  });

export const INCISIONS: OutlinePreset[] = [
  { key: 'linear', label: 'Linear', description: 'Straight incision.', place: 'Click the middle of the incision.', region: 'any', sizeMm: 80, points: [[-40, 0], [0, 0], [40, 0]], slit: true },
  { key: 'curvilinear', label: 'Curvilinear', description: 'Gently curved incision.', place: 'Click the middle of the incision.', region: 'any', sizeMm: 90, points: [[-42, -8], [-22, 2], [0, 6], [22, 2], [42, -8]], slit: true },
  { key: 's-shape', label: 'S-shaped', description: 'Lazy S, lengthens the scar line and lowers tension.', place: 'Click the middle of the incision.', region: 'any', sizeMm: 90, points: [[-42, 0], [-28, 8], [-14, 6], [0, 0], [14, -6], [28, -8], [42, 0]], slit: true },
  { key: 'c-shape', label: 'Horseshoe', description: 'Flap with its base below, for convexity approaches.', place: 'Click the middle of the area to expose.', region: 'any', sizeMm: 100, points: arc(50, -50, 230, 13).map(([x, y]): Point2 => [x, y * 1.05]) },
  {
    key: 'pterional', label: 'Pterional', description: 'From the root of the zygoma in front of the ear, behind the hairline, towards the midline.', place: 'Click just in front of the ear, at the root of the zygoma.', region: 'cranial', sizeMm: 130,
    points: [[0, 0], [-2, 22], [3, 48], [16, 74], [36, 96], [60, 110]],
  },
  {
    key: 'question-mark', label: 'Question mark', description: 'Large frontotemporoparietal flap, e.g. for decompression.', place: 'Click just in front of the ear, at the root of the zygoma.', region: 'cranial', sizeMm: 220,
    points: [[0, 0], [0, 24], [-18, 38], [-46, 42], [-74, 58], [-84, 86], [-70, 114], [-38, 130], [4, 132], [46, 122], [76, 108]],
  },
  {
    key: 'bicoronal', label: 'Bicoronal', description: 'From ear to ear behind the hairline; the flap is turned over the forehead.', place: 'Click the top of the head, in the midline.', region: 'cranial', sizeMm: 290, fromAbove: true,
    points: [[-4, -145], [2, -110], [12, -70], [18, -34], [20, 0], [18, 34], [12, 70], [2, 110], [-4, 145]], closing: [[52, 122], [92, 62], [92, -62], [52, -122]],
  },
  {
    key: 'retrosigmoid', label: 'Retrosigmoid', description: 'Slightly curved incision behind the ear for the cerebellopontine angle.', place: 'Click two finger widths behind the ear.', region: 'cranial', sizeMm: 80,
    points: [[4, 38], [-3, 22], [-6, 4], [-4, -16], [3, -38]], slit: true,
  },
  { key: 'midline', label: 'Midline', description: 'Straight midline incision for suboccipital and spinal approaches.', place: 'Click the middle of the incision, in the midline of the back.', region: 'any', sizeMm: 100, points: [[0, 50], [0, 25], [0, 0], [0, -25], [0, -50]], slit: true },
];
export const incisionPreset = (key: string): OutlinePreset | undefined => INCISIONS.find((p) => p.key === key);
/** A first shape that is placed by clicking on the middle of the area of interest. */
export const usualIncision = (region: string | null | undefined): 'midline' | 'c-shape' => (region?.startsWith('spine') || region === 'posterior_fossa' ? 'midline' : 'c-shape');

/** Closed outline of a bone or dural opening. */
export function openingOutline(shape: 'circle' | 'ellipse' | 'rounded', widthMm: number, heightMm: number, n = 48): Point2[] {
  const [a, b] = [widthMm / 2, (shape === 'circle' ? widthMm : heightMm) / 2];
  return Array.from({ length: n }, (_, i) => {
    const t = (i / n) * Math.PI * 2;
    const [c, s] = [Math.cos(t), Math.sin(t)];
    // A superellipse: straight sides with round corners.
    const e = shape === 'rounded' ? 0.55 : 1;
    return [a * Math.sign(c) * Math.abs(c) ** e, b * Math.sign(s) * Math.abs(s) ** e];
  });
}
/** Two crossing incisions; the ends are the corners of four triangular flaps. */
export const cruciateArms = (sizeMm: number): Point2[] => [[sizeMm / 2, 0], [0, sizeMm / 2], [-sizeMm / 2, 0], [0, -sizeMm / 2]];

export function place2(points: Point2[], options: { scale?: number; rotationDeg?: number; mirrored?: boolean }): Point2[] {
  const a = ((options.rotationDeg ?? 0) * Math.PI) / 180;
  const k = options.scale ?? 1;
  return points.map(([x, y]) => {
    const u = (options.mirrored ? -x : x) * k;
    const v = y * k;
    return [u * Math.cos(a) - v * Math.sin(a), u * Math.sin(a) + v * Math.cos(a)];
  });
}
