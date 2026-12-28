/** Solids that cut a tissue layer along an outline drawn on its surface. */
import type { ManifoldScope, Manifold } from '@/lib/geometry/manifold';
import { GeometryError } from '@/lib/geometry/contract';
import type { Vec3 } from '@/lib/geometry/mesh';
import { fromChart, sampleLayer, toChart, type Chart, type LayerMap, type Point2 } from './chart';

/** How far cutters reach beyond the layer, so that no skin of tissue remains */
const OVER_MM = 3;
/** Also below the depth a cut may have where the layer is thicker than that */
export const UNDER_MM = 0.6;
const REFINE_MM = 3;

const signedArea = (p: Point2[]): number => p.reduce((sum, [x, y], i) => { const [u, v] = p[(i + 1) % p.length]; return sum + x * v - u * y; }, 0) / 2;

/** Clean, simple polygons from a drawn outline, grown or shrunk by `offsetMm`. Largest first. */
export function region({ wasm, keep }: ManifoldScope, outline: Point2[], offsetMm = 0): Point2[][] {
  // The kernel fills counterclockwise loops only.
  let section = keep(new wasm.CrossSection([signedArea(outline) < 0 ? [...outline].reverse() : outline]));
  if (offsetMm) section = keep(section.offset(offsetMm, 'Round', 2, 32));
  section = keep(section.simplify(0.05));
  const parts = section.decompose().map(keep).sort((a, b) => b.area() - a.area());
  if (!parts.length || parts[0].area() < 1) throw new GeometryError('invalid_input', 'The outline is too small or crosses itself. Draw it again.');
  // Loops where the hand crossed its own line are not meant as separate openings.
  const least = parts[0].area() * 0.1;
  return parts.filter((p) => p.area() > least).flatMap((p) => p.toPolygons() as Point2[][]);
}

/** Path of a blade or craniotome of the given width: along an open line, or all around a closed one. */
export function track(scope: ManifoldScope, line: Point2[], closed: boolean, widthMm: number): Point2[][] {
  const { wasm, keep } = scope;
  if (closed) {
    const outer = keep(new wasm.CrossSection(region(scope, line, widthMm / 2)));
    return keep(outer.subtract(region(scope, line, -widthMm / 2))).toPolygons() as Point2[][];
  }
  // Short pieces with round joints: a hand-drawn line may turn sharply.
  const pieces = line.slice(1).flatMap((b, i) => {
    const a = line[i];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < 1e-6) return [];
    const [nx, ny] = [(-(b[1] - a[1]) / l) * (widthMm / 2), ((b[0] - a[0]) / l) * (widthMm / 2)];
    return [
      keep(new wasm.CrossSection([[[a[0] - nx, a[1] - ny], [b[0] - nx, b[1] - ny], [b[0] + nx, b[1] + ny], [a[0] + nx, a[1] + ny]]])),
      keep(keep(wasm.CrossSection.circle(widthMm / 2, 12)).translate(b)),
    ];
  });
  if (!pieces.length) throw new GeometryError('invalid_input', 'The line is too short.');
  return keep(keep(wasm.CrossSection.union(pieces)).simplify(0.03)).toPolygons() as Point2[][];
}

/** Radius down to which a cutter goes at a place of the chart */
const floorAt = (map: LayerMap, u: number, v: number): number => sampleLayer(map, map.inner, u, v, 'min') - UNDER_MM;
/** Whether a cutter gets through the layer at a place. Where the layer is thicker than the cut may be deep, it ends inside. */
export const getsThrough = (map: LayerMap, u: number, v: number): boolean => sampleLayer(map, map.end, u, v) >= floorAt(map, u, v);

/**
 * Solid over a region of the chart, from above the layer to just below it. With `exact` it ends
 * precisely at the inner radius, to split a layer instead of cutting through it.
 */
export function layerCutter({ wasm, keep }: ManifoldScope, map: LayerMap, polygons: Point2[][], depth: { overMm?: number; exact?: boolean } = {}): Manifold {
  const { chart } = map;
  const height = 12;
  const block = keep(keep(new wasm.CrossSection(polygons)).extrude(height));
  const fine = keep(block.refineToLength(REFINE_MM));
  return keep(
    fine.warpBatch((v: Float64Array, count: number) => {
      for (let i = 0; i < count; i++) {
        const [a, b, h] = [v[i * 3], v[i * 3 + 1], v[i * 3 + 2] / height];
        const top = sampleLayer(map, map.outer, a, b, 'max') + (depth.overMm ?? OVER_MM);
        const bottom = Math.max(0.3, depth.exact ? sampleLayer(map, map.inner, a, b) : floorAt(map, a, b));
        const p = fromChart(chart, a, b, bottom + (top - bottom) * h);
        v[i * 3] = p[0];
        v[i * 3 + 1] = p[1];
        v[i * 3 + 2] = p[2];
      }
    }),
  );
}

export const flatten = (chart: Chart, points: Vec3[]): Point2[] => points.map((p) => { const { u, v } = toChart(chart, p); return [u, v]; });
