/** A cut that is held open: its edges are drawn apart along the surface, widest in the middle of the line and not at all at its ends. */
import { GeometryError } from '@/lib/geometry/contract';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { dist, dot, pathLength, sub } from '@/lib/vec';
import { directionAt, fromChart, solidIntervals, toChart, type Chart, type Point2 } from './chart';
import { flatten, UNDER_MM } from './cutter';
import type { Slit } from './open';

/** The tissue beside the wound is pushed together over this many widths of the wound, */
const REACH = 2.5;
/** and nowhere to less than this share of what it was. */
const LEAST = 0.2;
/** Close to the ends of the line the edges part slowly, so that no small triangle turns over there */
const EASE_MM = 3;
/** So far away lies the point around which a straight line runs */
const FAR_MM = 10_000;
/** A hand that draws may go back this far */
const BACK_MM = 2;
/** As far around the head as the chart is used. Opposite to its middle it has no direction. */
const ROUND = 0.8 * Math.PI;

/** The middle of the circle through the ends and the middle of a line. */
function centerOf(line: Point2[]): Point2 {
  const [a, m, b] = [line[0], line[line.length >> 1], line[line.length - 1]];
  const [ux, uy, vx, vy] = [a[0] - m[0], a[1] - m[1], b[0] - m[0], b[1] - m[1]];
  const turn = 2 * (ux * vy - uy * vx);
  const [x, y] = [(vy * (ux ** 2 + uy ** 2) - uy * (vx ** 2 + vy ** 2)) / turn, (ux * (vx ** 2 + vy ** 2) - vx * (ux ** 2 + uy ** 2)) / turn];
  if (Math.hypot(x, y) < FAR_MM) return [m[0] + x, m[1] + y];
  const long = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return [m[0] - ((b[1] - a[1]) / long) * FAR_MM, m[1] + ((b[0] - a[0]) / long) * FAR_MM];
}

/**
 * Seen from the middle of a circle that fits the line, the line lies in one distance after the other, whether it is straight, curved
 * or turns round like a horseshoe. Every place of the chart moves straight away from that point or towards it, and places behind
 * each other stay in their order: nothing is torn, folded or turned over. The height over the apex stays, so that the tissue keeps
 * its thickness and slides over what lies under it.
 *
 * `mesh` is the layer with the slit in it, `widthMm` the distance of the edges in the middle of the line. `floor`: where the layer
 * ends in a filled body. The bottom that the cut has there stays under it. `openMm` is the narrowest way across the wound through
 * the middle of the line: less than `widthMm` where the line does not run square to the way its edges go there.
 */
export function spreadWound({ positions, indices }: MeshData, chart: Chart, { points: line, closed, widthMm: bladeMm }: Slit, widthMm: number, floor?: MeshData): { mesh: MeshData; openMm: number } {
  if (closed) throw new GeometryError('invalid_input', 'A closed line cannot be held open. Set “Held open by” to 0.');
  const flat = flatten(chart, line);
  const [cu, cv] = centerOf(flat);
  const [mu, mv] = [flat[line.length >> 1][0] - cu, flat[line.length >> 1][1] - cv];
  const angleOf = (x: number, y: number) => Math.atan2(mu * y - mv * x, mu * x + mv * y);
  const way = Math.sign(angleOf(flat[flat.length - 1][0] - cu, flat[flat.length - 1][1] - cv) - angleOf(flat[0][0] - cu, flat[0][1] - cv)) || 1;

  const angles: number[] = [];
  const heights = flat.map(([u, v]) => Math.hypot(u - cu, v - cv));
  for (const [i, [u, v]] of flat.entries()) {
    const angle = way * angleOf(u - cu, v - cv);
    const before = angles[i - 1] ?? angle;
    if (angle < before - BACK_MM / heights[i]) throw new GeometryError('invalid_input', 'This line turns back on itself and cannot be held open. Set “Held open by” to 0, or draw another line.');
    angles.push(Math.max(angle, before));
  }
  const [first, last] = [angles[0], angles[angles.length - 1]];
  /** Of the line, from the point around which it runs */
  const heightAt = (angle: number): number => {
    let [low, high] = [0, angles.length - 1];
    while (high - low > 1) {
      const half = (low + high) >> 1;
      if (angles[half] <= angle) low = half;
      else high = half;
    }
    const span = angles[high] - angles[low];
    return heights[low] + (span > 0 ? (angle - angles[low]) / span : 0) * (heights[high] - heights[low]);
  };

  // A straight line from edge to edge, at the height of the middle of the cut
  const radius = dist(chart.apex, line[line.length >> 1]);
  const most = Math.asin(Math.min(1, widthMm / 2 / radius)) * chart.radius - bladeMm / 2;
  if (most <= 0) return { mesh: { positions, indices }, openMm: bladeMm };
  // Towards the middle of the circle there is as much room as to the circle, and all around as much as the chart holds.
  const room = Math.min(ROUND * chart.radius - Math.max(...flat.map(([u, v]) => Math.hypot(u, v))), REACH * widthMm);
  const reach = { inner: Math.min(room, Math.min(...heights)), outer: room };
  // The tissue gives way fastest half way out, by one and a half times the mean.
  const possible = ((1 - LEAST) * (reach.inner - bladeMm / 2)) / 1.5;
  // No wound is held open wider than it is long: the edges would have to stretch to far more than their length.
  const lengthMm = Math.round(pathLength(line));
  if (widthMm > lengthMm && lengthMm < possible * 2) throw new GeometryError('invalid_input', `This line is too short to be held open by ${widthMm} mm. It can be held open by ${lengthMm} mm at most.`);
  if (most > possible) throw new GeometryError('invalid_input', `This line is too tightly curved to be held open by ${widthMm} mm. It can be held open by ${Math.max(0, Math.floor(possible * 2))} mm at most.`);

  const long = (last - first) * (heights.reduce((a, b) => a + b, 0) / heights.length);
  const ease = Math.min(EASE_MM, long / 4);
  const opened = (angle: number): number => {
    const end = (Math.min(angle - first, last - angle) / (last - first)) * long;
    return most * Math.sin((Math.PI * (end < ease ? end ** 2 / (2 * ease) : end - ease / 2)) / (long - ease));
  };
  const follows = (away: number, side: number): number => {
    // What the cut has left between its edges is stretched.
    const edge = bladeMm * 0.4;
    if (away < edge) return away / edge;
    const t = Math.min(1, Math.max(0, (away - bladeMm / 2) / (side - bladeMm / 2)));
    return 1 - t * t * (3 - 2 * t);
  };
  const under = (u: number, v: number, r: number): number | null => {
    const tops = solidIntervals(floor!, chart.apex, directionAt(chart, u, v)).map(([, top]) => top);
    return tops.length ? tops.reduce((a, b) => (Math.abs(b - r) < Math.abs(a - r) ? b : a)) : null;
  };

  const moved = positions.slice();
  for (let i = 0; i < moved.length; i += 3) {
    const p: Vec3 = [moved[i], moved[i + 1], moved[i + 2]];
    const { u, v, r } = toChart(chart, p);
    if (dot(sub(p, chart.apex), chart.axis) < Math.cos(ROUND) * r) continue;
    const [x, y] = [u - cu, v - cv];
    const angle = way * angleOf(x, y);
    if (angle <= first || angle >= last) continue;
    const height = Math.hypot(x, y);
    const away = height - heightAt(angle);
    const shift = opened(angle) * follows(Math.abs(away), away < 0 ? reach.inner : reach.outer);
    if (shift <= 0) continue;
    const k = (height + Math.sign(away) * shift) / height;
    const [a, b] = [cu + x * k, cv + y * k];
    let to = r;
    if (floor && Math.abs(away) < bladeMm) {
      const [here, there] = [under(u, v, r), under(a, b, r)];
      if (here !== null && there !== null && r < here) to = Math.min(r, there - UNDER_MM);
    }
    moved.set(fromChart(chart, a, b, to), i);
  }
  const edge = (side: 1 | -1): Point2[] => flat.map(([u, v], i) => {
    const [before, after] = [flat[Math.max(0, i - 1)], flat[Math.min(flat.length - 1, i + 1)]];
    const [x, y] = [(u - cu) / heights[i], (v - cv) / heights[i]];
    // The blade is as wide square to the line.
    const square = Math.abs(x * (after[1] - before[1]) - y * (after[0] - before[0])) / (Math.hypot(after[0] - before[0], after[1] - before[1]) || 1);
    const to = side * (bladeMm / 2 / Math.max(0.2, square) + Math.max(0, opened(angles[i])));
    return [u + x * to, v + y * to];
  });
  return { mesh: { positions: moved, indices }, openMm: narrowest(flat[line.length >> 1], edge(1), edge(-1), ([u, v]) => fromChart(chart, u, v, radius)) };
}
/** The shortest straight way from one edge of an opening through a point in it to the other edge. */
function narrowest([mu, mv]: Point2, one: Point2[], other: Point2[], place: (p: Point2) => Vec3): number {
  /** Where the edge is met in a direction, the nearest place */
  const meets = (edge: Point2[], x: number, y: number): Point2 | null => {
    let nearest = Infinity;
    for (let i = 1; i < edge.length; i++) {
      const [a, b] = [edge[i - 1], edge[i]].map(([u, v]) => ({ along: (u - mu) * x + (v - mv) * y, aside: (v - mv) * x - (u - mu) * y }));
      if (a.aside > 0 === b.aside > 0) continue;
      const along = a.along + ((b.along - a.along) * a.aside) / (a.aside - b.aside);
      if (along > 0) nearest = Math.min(nearest, along);
    }
    return Number.isFinite(nearest) ? [mu + x * nearest, mv + y * nearest] : null;
  };
  let least = Infinity;
  for (let degrees = 0; degrees < 360; degrees += 2) {
    const [x, y] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
    const [from, to] = [meets(one, x, y), meets(other, -x, -y)];
    if (from && to) least = Math.min(least, dist(place(from), place(to)));
  }
  return least;
}
